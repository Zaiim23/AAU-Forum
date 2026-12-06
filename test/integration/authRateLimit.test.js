'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApp } = require('../../appFactory');
const noteRoutes = require('../../routes/noteRoutes');
const { dbUser } = require('../../models/noteModel');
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

function createAuthApp() {
  noteRoutes.resetAuthRateLimiters();
  const app = createApp({ sessionMiddleware });
  app.set('io', { to() { return { emit() {} }; } });
  return app;
}

function form(fields) {
  return new URLSearchParams({ _csrf: TEST_CSRF_TOKEN, ...fields });
}

async function post(url, fields) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form(fields)
  });
}

test('login applies IP policy and additional IP+Userid policy without global account lockout', async t => {
  const findOne = t.mock.method(dbUser, 'findOne', async () => null);
  t.after(() => findOne.mock.restore());

  const app = createAuthApp();
  const testServer = await startTestHttpServer(app);
  try {
    // Same UserID repeatedly: 5 attempts allowed, 6th blocked by combined IP+Userid policy.
    for (let i = 0; i < 5; i += 1) {
      const response = await post(`${testServer.url}/login`, { Userid: 'some-user' });
      assert.equal(response.status, 401, `attempt ${i + 1}`);
    }
    const accountLimited = await post(`${testServer.url}/login`, { Userid: 'some-user' });
    assert.equal(accountLimited.status, 429);
    assert.ok(accountLimited.headers.get('retry-after'));
    assert.match(await accountLimited.text(), /Too many requests/);

    // Additional identifier limit is combined with IP; it does not lock out another key on this IP.
    const otherKey = await post(`${testServer.url}/login`, { Userid: 'other-user' });
    assert.equal(otherKey.status, 401);
  } finally {
    await testServer.close();
  }
});

test('login IP policy is conservative and varied identifiers cannot bypass it', async t => {
  const findOne = t.mock.method(dbUser, 'findOne', async () => null);
  t.after(() => findOne.mock.restore());

  const app = createAuthApp();
  const testServer = await startTestHttpServer(app);
  try {
    for (let i = 0; i < 10; i += 1) {
      const response = await post(`${testServer.url}/login`, { Userid: `user-${i}` });
      assert.equal(response.status, 401, `attempt ${i + 1}`);
    }
    const limited = await post(`${testServer.url}/login`, { Userid: 'user-11' });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally {
    await testServer.close();
  }
});

test('registration and alias share a conservative per-IP policy and apply before Multer', async t => {
  const exists = t.mock.method(dbUser, 'exists', async () => true);
  t.after(() => exists.mock.restore());

  const app = createAuthApp();
  app.set('emailOtpService', { async requestOtp() {} });
  const testServer = await startTestHttpServer(app);
  try {
    // Five attempts across aliases allowed; no file is needed to reach the existing duplicate-user path.
    for (let i = 0; i < 5; i += 1) {
      const path = i % 2 === 0 ? '/register' : '/adduser';
      const response = await post(`${testServer.url}${path}`, { email: `user-${i}@example.com`, username: 'Name', semester: 'Student' });
      assert.equal(response.status, 202, `attempt ${i + 1}`);
    }

    const limited = await post(`${testServer.url}/register`, { email: 'another@example.com', username: 'Name', semester: 'Student' });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
    assert.match(await limited.text(), /Too many requests/);
  } finally {
    await testServer.close();
  }
});
