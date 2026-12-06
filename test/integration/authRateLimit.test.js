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

test('registration shares a conservative per-IP policy and apply before Multer', async t => {
  const exists = t.mock.method(dbUser, 'exists', async () => true);
  t.after(() => exists.mock.restore());

  const app = createAuthApp();
  app.set('emailOtpService', { async requestOtp() {} });
  const testServer = await startTestHttpServer(app);
  try {
    // Five attempts across aliases allowed; no file is needed to reach the existing duplicate-user path.
    for (let i = 0; i < 5; i += 1) {
      const path = '/register';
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
