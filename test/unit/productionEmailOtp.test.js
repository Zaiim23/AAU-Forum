'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  REQUIRED_ENVIRONMENT,
  createProductionEmailOtpDependencies
} = require('../../services/productionEmailOtp');

const SECRET_OTP = 'o'.repeat(32);
const VALID_ENVIRONMENT = Object.freeze({
  GOOGLE_OAUTH_CLIENT_ID: '123456789-test.apps.googleusercontent.com',
  GOOGLE_OAUTH_CLIENT_SECRET: 'test-client-secret',
  GOOGLE_OAUTH_REFRESH_TOKEN: 'test-refresh-token',
  EMAIL_FROM: 'aauforum.dk@gmail.com',
  OTP_SECRET: SECRET_OTP
});

function environment(overrides = {}) { return { ...VALID_ENVIRONMENT, ...overrides }; }
function asyncTransport() { return { async send() {} }; }
function mongoOtpModel() {
  return { findOneAndUpdate() {}, findOne() {}, findOneAndDelete() {}, deleteOne() {} };
}
function injectedOtpStore() { return { async save() {}, async verify() { return false; } }; }

function assertSafeStartupError(fn, name, forbidden = []) {
  assert.throws(fn, error => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(name));
    const output = `${error.message}\n${error.stack || ''}`;
    for (const secret of forbidden) {
      if (typeof secret === 'string' && secret.trim()) assert.equal(output.includes(secret), false);
    }
    return true;
  });
}

test('required production Email OTP environment variables are documented + checked', () => {
  assert.deepEqual([...REQUIRED_ENVIRONMENT].sort(), [
    'EMAIL_FROM',
    'GOOGLE_OAUTH_CLIENT_ID',
    'GOOGLE_OAUTH_CLIENT_SECRET',
    'GOOGLE_OAUTH_REFRESH_TOKEN',
    'OTP_SECRET'
  ]);
});

test('production constructs + returns shared Mongo OTP store + Gmail email OTP service + same OTP secret', () => {
  const result = createProductionEmailOtpDependencies(environment(), {
    transport: asyncTransport(),
    OTPToken: mongoOtpModel()
  });

  assert.equal(typeof result.emailOtpService.requestOtp, 'function');
  assert.equal(typeof result.otpStore.save, 'function');
  assert.equal(typeof result.otpStore.verify, 'function');
  assert.equal(typeof result.otpStore.invalidate, 'function');
  assert.equal(result.otpSecret, SECRET_OTP);
  assert.deepEqual(Object.keys(result.otpStore).sort(), ['invalidate', 'save', 'verify']);
});

test('Google OAuth transport construction uses required provider env without making any Google or MongoDB request', () => {
  const result = createProductionEmailOtpDependencies(environment(), {
    OTPToken: mongoOtpModel(),
    fetchImpl: async () => { throw new Error('must not call'); }
  });

  assert.equal(typeof result.emailOtpService.requestOtp, 'function');
  assert.equal(typeof result.otpStore.save, 'function');
});

test('missing, blank, malformed, padded, and injected invalid Google OAuth configuration is rejected safely', () => {
  const names = ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN'];
  for (const name of names) {
    const without = environment(); delete without[name];
    assertSafeStartupError(() => createProductionEmailOtpDependencies(without, { OTPToken: mongoOtpModel() }), name);

    for (const value of ['', '   ', null, false, 0, [], {}, ' padded', 'padded ', 'two words', 'line\r\nbreak']) {
      const invalidValue = typeof value === 'string' ? value : 'test-value';
      assertSafeStartupError(() => createProductionEmailOtpDependencies(environment({ [name]: value }), { OTPToken: mongoOtpModel() }), name);
      assertSafeStartupError(() => createProductionEmailOtpDependencies(environment({ [name]: value }), { OTPToken: mongoOtpModel() }), name, [invalidValue]);
    }
  }
});

test('EMAIL_FROM is required + valid; provider errors contain no rejected address + no message contents', () => {
  let emailFrom = environment(); delete emailFrom.EMAIL_FROM;
  assertSafeStartupError(() => createProductionEmailOtpDependencies(emailFrom, { transport: asyncTransport(), OTPToken: mongoOtpModel() }), 'EMAIL_FROM');

  for (const value of ['', '   ', null, false, 0, [], {}, 'not-an-email', 'a@example', 'a@example.com\r\nBcc:x@example.com', ' a@example.com\nBcc:x@example.com']) {
    assertSafeStartupError(() => createProductionEmailOtpDependencies(environment({ EMAIL_FROM: value }), { transport: asyncTransport(), OTPToken: mongoOtpModel() }), 'EMAIL_FROM');
  }

  const rejectedSecretAddress = 'sensitive-person@example.com\r\nBcc:victim@example.com';
  assertSafeStartupError(
    () => createProductionEmailOtpDependencies(environment({ EMAIL_FROM: rejectedSecretAddress }), { transport: asyncTransport(), OTPToken: mongoOtpModel() }),
    'EMAIL_FROM',
    ['sensitive-person@example.com', 'victim@example.com', '123456']
  );
});

test('OTP_SECRET is required + secure + independently supplied; no insecure fallback + no rejected secret output', () => {
  let withoutSecret = environment(); delete withoutSecret.OTP_SECRET;
  assertSafeStartupError(() => createProductionEmailOtpDependencies(withoutSecret, { transport: asyncTransport(), OTPToken: mongoOtpModel() }), 'OTP_SECRET');

  const invalidSecrets = [
    '', '   ', null, false, 0, [], {}, 'short', 'x'.repeat(31), 'x'.repeat(32) + '\n',
    'replace-this-with-a-long-random-value',
    'changeme', 'change-me', 'secret', 'test', 'password', 'undefined', 'null', 'not-set'
  ];
  for (const value of invalidSecrets) {
    assertSafeStartupError(() => createProductionEmailOtpDependencies(environment({ OTP_SECRET: value }), { transport: asyncTransport(), OTPToken: mongoOtpModel() }), 'OTP_SECRET');
  }

  const rejectedValue = 'short-secret';
  assertSafeStartupError(() => createProductionEmailOtpDependencies(environment({ OTP_SECRET: rejectedValue }), { transport: asyncTransport(), OTPToken: mongoOtpModel() }), 'OTP_SECRET', [rejectedValue]);
});

test('OTP_SECRET is not read from SESSION_SECRET + no provider defaults are used', () => {
  const env = environment(); delete env.OTP_SECRET; env.SESSION_SECRET = 's'.repeat(32);
  assertSafeStartupError(() => createProductionEmailOtpDependencies(env, { transport: asyncTransport(), OTPToken: mongoOtpModel() }), 'OTP_SECRET');
});

test('transport injection does not require Google provider configuration; other dependency injection remains supported', () => {
  const result = createProductionEmailOtpDependencies({ EMAIL_FROM: 'aauforum.dk@gmail.com', OTP_SECRET: SECRET_OTP }, { transport: asyncTransport(), OTPToken: mongoOtpModel() });
  assert.equal(typeof result.emailOtpService.requestOtp, 'function');

  const injectedEmailDelivery = { async sendEmail() {} };
  const resultWithEmailDelivery = createProductionEmailOtpDependencies({ OTP_SECRET: SECRET_OTP }, { emailDelivery: injectedEmailDelivery, OTPToken: mongoOtpModel() });
  assert.equal(typeof resultWithEmailDelivery.emailOtpService.requestOtp, 'function');
});

test('injected OTP secret is required + valid; no insecure fallback is used', () => {
  const emailOtpService = { async requestOtp() {} };
  const otpStore = injectedOtpStore();
  assert.throws(() => createProductionEmailOtpDependencies({}, { emailOtpService, otpStore, otpSecret: 'injected test secret' }), /OTP_SECRET/);
});

test('fully injected valid production services are returned unchanged; no provider construction or environment reads', () => {
  const emailOtpService = { async requestOtp() {} };
  const otpStore = injectedOtpStore();
  const otpSecret = SECRET_OTP;
  const result = createProductionEmailOtpDependencies({}, { emailOtpService, otpStore, otpSecret });
  assert.strictEqual(result.emailOtpService, emailOtpService);
  assert.strictEqual(result.otpStore, otpStore);
  assert.strictEqual(result.otpSecret, otpSecret);
});
