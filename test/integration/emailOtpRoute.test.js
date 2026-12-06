'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApp } = require('../../appFactory');
const noteRoutes = require('../../routes/noteRoutes');
const { startTestHttpServer } = require('../helpers/httpServer');

const TEST_CSRF_TOKEN = 'a'.repeat(64);

function sessionMiddleware(req, res, next) {
  req.session = {
    csrfToken: TEST_CSRF_TOKEN,
    save(callback) { callback(null); },
    regenerate(callback) { callback(null); },
    destroy(callback) { callback(null); }
  };
  next();
}

function createOtpApp(emailOtpService) {
  noteRoutes.resetAuthRateLimiters();
  const app = createApp({ sessionMiddleware, emailOtpService });
  app.set('io', { to() { return { emit() {} }; } });
  return app;
}

async function postOtp(url, { email = ' USER@Example.COM ', csrf = true } = {}) {
  const body = new URLSearchParams({ email });
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (csrf) {
    body.set('_csrf', TEST_CSRF_TOKEN);
    headers['X-CSRF-Token'] = TEST_CSRF_TOKEN;
  }

  return fetch(`${url}/email-otp/request`, { method: 'POST', headers, body });
}

test('POST /email-otp/request delegates normalized email and preserves CSRF', async () => {
  const calls = [];
  const emailOtpService = { async requestOtp(email) { calls.push(email); } };
  const testServer = await startTestHttpServer(createOtpApp(emailOtpService));
  try {
    const response = await postOtp(testServer.url);
    assert.equal(response.status, 202);
    assert.deepEqual(calls, ['user@example.com']);
    const text = await response.text();
    assert.ok(!text.includes('123456'));
    assert.ok(!text.includes('secret'));
  } finally {
    await testServer.close();
  }
});

test('POST /email-otp/request rejects missing or invalid email safely', async () => {
  const calls = [];
  const testServer = await startTestHttpServer(createOtpApp({ async requestOtp(email) { calls.push(email); } }));
  try {
    const response = await postOtp(testServer.url, { email: 'not-an-email' });
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
    assert.ok(!(await response.text()).includes('not-an-email'));
  } finally {
    await testServer.close();
  }
});

test('POST /email-otp/request service failure is generic', async () => {
  const testServer = await startTestHttpServer(createOtpApp({
    async requestOtp() { throw new Error('secret provider error and OTP 123456'); }
  }));
  try {
    const response = await postOtp(testServer.url);
    assert.equal(response.status, 503);
    const text = await response.text();
    assert.ok(!text.includes('123456'));
    assert.ok(!text.includes('secret'));
    assert.ok(!text.includes('provider'));
  } finally {
    await testServer.close();
  }
});

test('POST /email-otp/request requires CSRF before service invocation', async () => {
  const calls = [];
  const testServer = await startTestHttpServer(createOtpApp({ async requestOtp(email) { calls.push(email); } }));
  try {
    const response = await postOtp(testServer.url, { csrf: false });
    assert.equal(response.status, 403);
    assert.equal(calls.length, 0);
  } finally {
    await testServer.close();
  }
});

test('POST /email-otp/request has per-IP OTP policy and preserves existing login limits', async () => {
  const calls = [];
  const testServer = await startTestHttpServer(createOtpApp({ async requestOtp(email) { calls.push(email); } }));
  try {
    for (let i = 0; i < 5; i += 1) {
      const response = await postOtp(testServer.url, { email: `user-${i}@example.com` });
      assert.equal(response.status, 202, `attempt ${i + 1}`);
    }

    const limited = await postOtp(testServer.url, { email: 'another@example.com' });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
    assert.ok(!(await limited.text()).includes('another@example.com'));
    assert.equal(calls.length, 5);
  } finally {
    await testServer.close();
  }
});

test('missing email OTP service fails safely', async () => {
  const testServer = await startTestHttpServer(createOtpApp(undefined));
  try {
    const response = await postOtp(testServer.url);
    assert.equal(response.status, 503);
    assert.ok(!(await response.text()).includes('user@example.com'));
  } finally {
    await testServer.close();
  }
});
