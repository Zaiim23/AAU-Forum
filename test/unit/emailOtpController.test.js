'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createEmailOtpController } = require('../../controllers/emailOtpController');

function createResponse() {
  return {
    statusCode: 200,
    jsonCalls: [],
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.jsonCalls.push(payload); return this; }
  };
}

function createService(overrides = {}) {
  return {
    calls: [],
    async requestOtp(email) { this.calls.push(email); },
    ...overrides
  };
}

test('valid email request is normalized and delegated to injected emailOtpService', async () => {
  const emailOtpService = createService();
  const controller = createEmailOtpController({ emailOtpService });
  const res = createResponse();

  await controller({ body: { email: '  USER@Example.COM  ' } }, res);

  assert.deepEqual(emailOtpService.calls, ['user@example.com']);
  assert.equal(res.statusCode, 202);
  assert.equal(res.jsonCalls.length, 1);
  assert.equal(res.jsonCalls[0].ok, true);
  assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('secret'));
});

test('missing and invalid email input is rejected safely without invoking service', async () => {
  const invalidEmails = [
    undefined,
    null,
    '',
    '   ',
    'not-an-email',
    'a@',
    '@example.com',
    'a@example',
    'a@example..com',
    'a b@example.com',
    'a@@example.com',
    'a@-example.com',
    123,
    {},
    []
  ];

  for (const email of invalidEmails) {
    const emailOtpService = createService();
    const controller = createEmailOtpController({ emailOtpService });
    const res = createResponse();

    await controller({ body: { email } }, res);

    assert.equal(res.statusCode, 400, String(email));
    assert.equal(emailOtpService.calls.length, 0);
    assert.equal(res.jsonCalls[0].ok, false);
    assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
  }

  for (const body of [undefined, null, {}, { email: null }, { _csrf: 'x' }]) {
    const emailOtpService = createService();
    const controller = createEmailOtpController({ emailOtpService });
    const res = createResponse();

    await controller({ body }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(emailOtpService.calls.length, 0);
  }
});

test('service failure is safe and does not expose provider, OTP, secret, or internal details; server log is sanitized', async t => {
  const logs = [];
  const errorMock = t.mock.method(console, 'error', (...args) => logs.push(args));
  t.after(() => errorMock.mock.restore());

  const emailOtpService = createService({
    async requestOtp() {
      throw new Error('secret provider token and OTP 123456 and Mongo details');
    }
  });
  const controller = createEmailOtpController({ emailOtpService });
  const res = createResponse();

  await controller({ body: { email: 'user@example.com' } }, res);

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.jsonCalls, [{ ok: false, message: 'Unable to request a login code. Please try again later.' }]);
  assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('secret'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('provider'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('Mongo'));
  assert.equal(logs.length, 1);
  const serializedLogs = JSON.stringify(logs);
  assert.ok(!serializedLogs.includes('123456'));
  assert.ok(!serializedLogs.includes('secret provider token and OTP 123456 and Mongo details'));
  assert.ok(!serializedLogs.includes('hunter2'));
});

test('service return value cannot leak OTP or secrets', async () => {
  const emailOtpService = createService({ async requestOtp() { return { otp: '123456', secret: 'nope' }; } });
  const controller = createEmailOtpController({ emailOtpService });
  const res = createResponse();

  await controller({ body: { email: 'user@example.com' } }, res);

  assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('nope'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('secret'));
});

test('dependency validation requires injected emailOtpService.requestOtp', () => {
  for (const emailOtpService of [undefined, null, {}, [], { requestOtp: null }, { requestOtp: 'x' }, 'service']) {
    assert.throws(() => createEmailOtpController({ emailOtpService }), TypeError);
  }

  assert.doesNotThrow(() => createEmailOtpController({ emailOtpService: createService() }));
});
