'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createApp } = require('../../appFactory');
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

test('multipart uploads are rejected before Multer writes files when X-CSRF-Token is missing or invalid', async () => {
  const uploadsDir = path.resolve(__dirname, '../../uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const before = fs.readdirSync(uploadsDir).sort();

  const app = createApp({ sessionMiddleware });
  app.set('io', { to() { return { emit() {} }; } });

  const testServer = await startTestHttpServer(app);
  try {
    for (const headerToken of [undefined, 'invalid-token', 'b'.repeat(64)]) {
      const form = new FormData();
      form.append('email', 'multipart@example.com');
      form.append('username', 'Multipart User');
      form.append('semester', 'Student');
      form.append('_csrf', TEST_CSRF_TOKEN); // body _csrf alone is insufficient for multipart
      form.append('profilePic', new Blob(['not-a-real-image'], { type: 'image/png' }), 'evil.png');

      const headers = {};
      if (headerToken !== undefined) headers['X-CSRF-Token'] = headerToken;
      const response = await fetch(`${testServer.url}/register`, { method: 'POST', body: form, headers });

      assert.equal(response.status, 403, `header=${String(headerToken)}`);
      assert.match(await response.text(), /Invalid or missing CSRF token\./);
      assert.deepEqual(fs.readdirSync(uploadsDir).sort(), before);
    }
  } finally {
    await testServer.close();
  }

  assert.deepEqual(fs.readdirSync(uploadsDir).sort(), before);
});
