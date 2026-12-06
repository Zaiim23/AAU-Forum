'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { createApp } = require('../../appFactory');
const noteRoutes = require('../../routes/noteRoutes');
const { startTestHttpServer } = require('../helpers/httpServer');

const TEST_CSRF_TOKEN = 'a'.repeat(64);
const OBJECT_ID = new mongoose.Types.ObjectId('0123456789abcdef01234567');

function sessionMiddleware(req, res, next) {
  req.session = {
    csrfToken: TEST_CSRF_TOKEN,
    save(callback) { callback(null); },
    regenerate(callback) { callback(null); },
    destroy(callback) { callback(null); }
  };
  next();
}

function createVerificationApp({ userModel, otpStore, otpSecret = 'test-otp-secret', emailOtpService, sessionMiddleware: customSessionMiddleware } = {}) {
  noteRoutes.resetAuthRateLimiters();
  const app = createApp({
    sessionMiddleware: customSessionMiddleware || sessionMiddleware,
    userModel,
    otpStore,
    otpSecret,
    emailOtpService
  });
  app.set('io', { to() { return { emit() {} }; } });
  return app;
}

async function postVerify(url, { email = ' USER@Example.COM ', otp = '123456', csrf = true, sessionVersion } = {}) {
  const body = new URLSearchParams({ email, otp });
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (csrf) {
    body.set('_csrf', TEST_CSRF_TOKEN);
    headers['X-CSRF-Token'] = TEST_CSRF_TOKEN;
  }
  if (sessionVersion !== undefined) body.set('sessionVersion', String(sessionVersion));
  return fetch(`${url}/email-otp/verify`, { method: 'POST', headers, body });
}

function verifiedUser() {
  return { _id: OBJECT_ID, emailNormalized: 'user@example.com', emailVerified: true, sessionVersion: 4 };
}

test('POST /email-otp/verify awaits real session persistence and stores only _id + sessionVersion', async () => {
  const calls = { findOne: [], verify: [] };
  const savedSessions = [];
  let regenerateCalls = 0;
  let saveCompleted = false;
  const userModel = { async findOne(query) { calls.findOne.push(query); return verifiedUser(); } };
  const otpStore = { async verify(email, otp, secret) { calls.verify.push({ email, otp, secret }); return true; } };

  // Observe the injected session; use the real establishAuthenticatedSession helper unchanged.
  const observingSessionMiddleware = (req, res, next) => {
    req.session = {
      csrfToken: TEST_CSRF_TOKEN,
      regenerate(callback) { regenerateCalls += 1; callback(null); },
      save(callback) {
        const snapshot = { ...req.session, user: req.session.user ? { ...req.session.user } : undefined };
        setImmediate(() => {
          savedSessions.push(snapshot);
          saveCompleted = true;
          callback(null);
        });
      },
      destroy(callback) { callback(null); }
    };
    next();
  };

  const testServer = await startTestHttpServer(createVerificationApp({
    userModel,
    otpStore,
    sessionMiddleware: observingSessionMiddleware
  }));
  try {
    const response = await postVerify(testServer.url, { sessionVersion: 999 });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, message: 'Login code verified.' });
    assert.deepEqual(calls.findOne, [{ emailNormalized: 'user@example.com' }]);
    assert.deepEqual(calls.verify, [{ email: 'user@example.com', otp: '123456', secret: 'test-otp-secret' }]);
    assert.ok(!JSON.stringify(calls).includes('999'));

    assert.equal(regenerateCalls, 1);
    assert.equal(saveCompleted, true);
    assert.equal(savedSessions.length, 1);
    const savedUser = savedSessions[0].user;
    assert.deepEqual(savedUser, { _id: OBJECT_ID.toString(), sessionVersion: 4 });
    assert.deepEqual(Object.keys(savedUser).sort(), ['_id', 'sessionVersion']);
    assert.ok(!('emailNormalized' in savedUser));
    assert.ok(!('emailVerified' in savedUser));
    assert.ok(!('legacyAuth' in savedSessions[0]));
    assert.ok(!('otp' in savedUser));
    assert.ok(!('otpHash' in savedUser));
  } finally {
    await testServer.close();
  }
});

test('POST /email-otp/verify missing and malformed input and generic failures', async () => {
  const testServer = await startTestHttpServer(createVerificationApp({
    userModel: { async findOne() { return verifiedUser(); } },
    otpStore: { async verify() { return true; } }
  }));
  try {
    for (const { email, otp } of [{ email: '', otp: '123456' }, { email: 'bad', otp: '123456' }, { email: 'user@example.com', otp: '12345' }, { email: 'user@example.com', otp: '123456x' }]) {
      const response = await postVerify(testServer.url, { email, otp });
      assert.equal(response.status, 400);
      const text = await response.text();
      assert.ok(!text.includes('123456'));
      assert.ok(!text.includes('user@example.com'));
    }
  } finally {
    await testServer.close();
  }
});

test('POST /email-otp/verify incorrect OTP store failure and missing dependencies are generic', async () => {
  for (const options of [
    { userModel: { async findOne() { return verifiedUser(); } }, otpStore: { async verify() { return false; } } },
    { userModel: { async findOne() { return verifiedUser(); } }, otpStore: { async verify() { throw new Error('secret Mongo details'); } } },
    { userModel: { async findOne() { return null; } }, otpStore: { async verify() { return true; } } },
    { userModel: { async findOne() { return { ...verifiedUser(), emailVerified: false }; } }, otpStore: { async verify() { return true; } } },
    { userModel: { async findOne() { return verifiedUser(); } }, otpStore: null },
    { userModel: { async findOne() { return verifiedUser(); } }, otpStore: { async verify() { return true; } }, otpSecret: null }
  ]) {
    const testServer = await startTestHttpServer(createVerificationApp(options));
    try {
      const response = await postVerify(testServer.url);
      assert.ok(response.status === 401 || response.status === 503, `status ${response.status}`);
      const text = await response.text();
      assert.ok(!text.includes('secret'));
      assert.ok(!text.includes('Mongo'));
      assert.ok(!text.includes('123456'));
      assert.ok(!text.includes('hash'));
    } finally {
      await testServer.close();
    }
  }
});

test('POST /email-otp/verify requires CSRF before OTP store or session', async () => {
  const calls = [];
  const testServer = await startTestHttpServer(createVerificationApp({
    userModel: { async findOne() { calls.push('findOne'); return verifiedUser(); } },
    otpStore: { async verify() { calls.push('verify'); return true; } }
  }));
  try {
    const response = await postVerify(testServer.url, { csrf: false });
    assert.equal(response.status, 403);
    assert.deepEqual(calls, []);
  } finally {
    await testServer.close();
  }
});

test('POST /email-otp/verify has per-IP and per-IP-plus-email policies without global account lockout', async () => {
  const testServer = await startTestHttpServer(createVerificationApp({
    userModel: { async findOne() { return verifiedUser(); } },
    otpStore: { async verify() { return false; } }
  }));
  try {
    // Five attempts per 15 minutes per IP + normalized email; sixth for same email is blocked.
    for (let i = 0; i < 5; i += 1) {
      const response = await postVerify(testServer.url, { otp: `00000${i}` });
      assert.equal(response.status, 401, `attempt ${i + 1}`);
    }
    const accountLimited = await postVerify(testServer.url, { otp: '000005' });
    assert.equal(accountLimited.status, 429);
    assert.ok(accountLimited.headers.get('retry-after'));
    assert.ok(!(await accountLimited.text()).includes('user@example.com'));

    // Combined key does not create a global lockout for another email on same IP; IP policy still applies separately.
    const otherEmail = await postVerify(testServer.url, { email: 'other@example.com', otp: '123456' });
    assert.equal(otherEmail.status, 401);
  } finally {
    await testServer.close();
  }
});

test('five attempts for one normalized email do not trigger per-IP-plus-email limiter for a different email', async () => {
  const testServer = await startTestHttpServer(createVerificationApp({
    userModel: { async findOne() { return verifiedUser(); } },
    otpStore: { async verify() { return false; } }
  }));
  try {
    // Normalization variations share one per-IP-plus-email key.
    for (let i = 0; i < 5; i += 1) {
      const email = i % 2 === 0 ? ' USER@Example.COM ' : 'user@example.com';
      const response = await postVerify(testServer.url, { email, otp: `00000${i}` });
      assert.equal(response.status, 401, `attempt ${i + 1}`);
    }

    const otherEmail = await postVerify(testServer.url, { email: 'other@example.com', otp: '123456' });
    assert.equal(otherEmail.status, 401);
  } finally {
    await testServer.close();
  }
});

test('per-IP verification limit blocks after ten attempts even with different email addresses', async () => {
  const testServer = await startTestHttpServer(createVerificationApp({
    userModel: { async findOne() { return verifiedUser(); } },
    otpStore: { async verify() { return false; } }
  }));
  try {
    for (let i = 0; i < 10; i += 1) {
      const response = await postVerify(testServer.url, { email: `user-${i}@example.com`, otp: '123456' });
      assert.equal(response.status, 401, `attempt ${i + 1}`);
    }

    const limited = await postVerify(testServer.url, { email: 'another-unique@example.com', otp: '123456' });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally {
    await testServer.close();
  }
});

test('existing OTP request route remains registered and functional', async () => {
  const requestCalls = [];
  const testServer = await startTestHttpServer(createVerificationApp({
    emailOtpService: { async requestOtp(email) { requestCalls.push(email); } },
    userModel: { async findOne() { return verifiedUser(); } },
    otpStore: { async verify() { return true; } }
  }));
  try {
    const body = new URLSearchParams({ _csrf: TEST_CSRF_TOKEN, email: ' USER@Example.COM ' });
    const response = await fetch(`${testServer.url}/email-otp/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': TEST_CSRF_TOKEN },
      body
    });
    assert.equal(response.status, 202);
    assert.deepEqual(requestCalls, ['user@example.com']);
  } finally {
    await testServer.close();
  }
});
