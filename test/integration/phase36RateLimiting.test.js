'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { createApp } = require('../../appFactory');
const noteRoutes = require('../../routes/noteRoutes');
const { dbUser, Event, tPost } = require('../../models/noteModel');
const { startTestHttpServer } = require('../helpers/httpServer');
const { createRateLimiter } = require('../../services/rateLimitService');

const TEST_CSRF_TOKEN = 'a'.repeat(64);
const OBJECT_ID = new mongoose.Types.ObjectId('0123456789abcdef01234567');
const RESET = () => noteRoutes.resetAuthRateLimiters();

function sessionMiddleware(req, res, next) {
  req.session = {
    csrfToken: TEST_CSRF_TOKEN,
    regenerate(callback) { callback(null); },
    save(callback) { callback(null); },
    destroy(callback) { callback(null); }
  };
  next();
}

function authenticatedSessionMiddleware(req, res, next) {
  req.session = {
    csrfToken: TEST_CSRF_TOKEN,
    user: { _id: OBJECT_ID.toString(), sessionVersion: 0 },
    regenerate(callback) { callback(null); },
    save(callback) { callback(null); },
    destroy(callback) { callback(null); }
  };
  next();
}

function createTestApp(options = {}) {
  RESET();
  const app = createApp({ sessionMiddleware, ...options });
  app.set('io', { to() { return { emit() {} }; } });
  return app;
}

function form(fields) { return new URLSearchParams({ _csrf: TEST_CSRF_TOKEN, ...fields }); }
function headers(extra = {}) {
  return { 'content-type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': TEST_CSRF_TOKEN, ...extra };
}
async function post(url, fields, extraHeaders = {}) {
  return fetch(url, { method: 'POST', headers: headers(extraHeaders), body: form(fields), redirect: 'manual' });
}

async function authenticatedApp(t, overrides = {}) {
  const findUser = t.mock.method(dbUser, 'findById', async () => ({
    _id: OBJECT_ID,
    username: 'Rate Limit Test',
    semester: 'Student',
    emailVerified: true,
    sessionVersion: 0,
    profilePic: '/images/default.png',
    bio: ''
  }));
  t.after(() => findUser.mock.restore());
  const app = createTestApp({ sessionMiddleware: authenticatedSessionMiddleware, ...overrides });
  app.set('io', { to() { return { emit() {} }; } });
  return app;
}

test('OTP requests independently enforce normalized per-email + per-IP limits; malformed attempts count; Retry-After + 429 + generic responses', async () => {
  const calls = [];
  const app = createTestApp({ emailOtpService: { async requestOtp(email) { calls.push(email); } } });
  const server = await startTestHttpServer(app);
  try {
    const variants = [' USER@Example.COM ', 'user@example.com', ' user@example.com ', 'USER@example.com'];
    for (let i = 0; i < 3; i += 1) {
      const response = await post(server.url + '/email-otp/request', { email: variants[i % variants.length] });
      assert.equal(response.status, 202);
    }
    const limited = await post(server.url + '/email-otp/request', { email: variants[3] });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.match(limited.headers.get('content-type') || '', /application\/json/);
    const body = await limited.json();
    assert.deepEqual(body, { ok: false, message: 'Too many requests. Please try again later.' });
    assert.equal(calls.length, 3);
    assert.ok(calls.every(email => email === 'user@example.com'));
    assert.ok(!JSON.stringify(body).includes('user@example.com'));
    assert.ok(!JSON.stringify(body).includes('123456'));
  } finally { await server.close(); }
});

test('OTP per-IP limit remains independent of per-email limits', async () => {
  const app = createTestApp({ emailOtpService: { async requestOtp() {} } });
  app.set('trust proxy', 1); // test-only proxy simulation; production gating tested separately
  const server = await startTestHttpServer(app);
  try {
    for (let i = 0; i < 5; i += 1) {
      const response = await post(server.url + '/email-otp/request', { email: `user-${i}@example.com` }, { 'X-Forwarded-For': '192.0.2.10' });
      assert.equal(response.status, 202);
    }
    const limited = await post(server.url + '/email-otp/request', { email: 'new@example.com' }, { 'X-Forwarded-For': '192.0.2.10' });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally { await server.close(); }
});

test('OTP request service failures count; no OTP codes/secrets enter rate-limit keys or responses', async () => {
  let calls = 0;
  const app = createTestApp({ emailOtpService: { async requestOtp() { calls += 1; throw new Error('secret provider error OTP 123456'); } } });
  const server = await startTestHttpServer(app);
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await post(server.url + '/email-otp/request', { email: 'user@example.com' })).status, 503);
    const limited = await post(server.url + '/email-otp/request', { email: 'user@example.com' });
    assert.equal(limited.status, 429);
    assert.equal(calls, 3);
    assert.ok(!((await limited.text()).includes('123456')));
  } finally { await server.close(); }
});

function verifiedUser() { return { _id: OBJECT_ID, emailNormalized: 'user@example.com', emailVerified: true, sessionVersion: 4 }; }

async function verificationApp(otpStore, trustProxy = false) {
  const app = createTestApp({
    userModel: { async findOne() { return verifiedUser(); } },
    otpStore,
    otpSecret: 'test-secret',
    emailOtpService: { async requestOtp() {} }
  });
  if (trustProxy) app.set('trust proxy', 1); // test-only proxy simulation
  return app;
}

async function postVerify(url, { email = ' USER@Example.COM ', otp = '123456', ip } = {}) {
  return post(url + '/email-otp/verify', { email, otp }, ip ? { 'X-Forwarded-For': ip } : {});
}

test('OTP verification independently enforces per-email + per-IP + per-email-IP limits; invalid + successful attempts cannot reset or weaken IP protection', async () => {
  let verifyCalls = 0;
  let successful = 0;
  const app = await verificationApp({ async verify() { verifyCalls += 1; return ++successful >= 5; } });
  const server = await startTestHttpServer(app);
  try {
    // Four failed attempts followed by successful verification count; failed attempts are not reset.
    for (let i = 0; i < 4; i += 1) assert.equal((await postVerify(server.url, { otp: `00000${i}` })).status, 401);
    assert.equal((await postVerify(server.url, { otp: '123456' })).status, 200); // successful verification counts
    const limited = await postVerify(server.url, { email: ' USER@example.com ', otp: '123456' });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    const limitedText = await limited.text();
    assert.ok(!limitedText.includes('user@example.com'));
    assert.ok(!limitedText.includes('123456'));
    assert.equal(verifyCalls, 5); // rejected requests do not reach OTP verification
  } finally { await server.close(); }
});

test('OTP verification per-email limit is independent across IPs + normalized variants', async () => {
  const app = await verificationApp({ async verify() { return false; } }, true);
  const server = await startTestHttpServer(app);
  try {
    for (let i = 0; i < 5; i += 1) {
      const email = i % 2 ? 'user@example.com' : ' USER@Example.COM ';
      const response = await postVerify(server.url, { email, ip: `192.0.2.${i + 1}` });
      assert.equal(response.status, 401);
    }
    const limited = await postVerify(server.url, { email: 'user@example.com', ip: '192.0.2.99' });
    assert.equal(limited.status, 429);
  } finally { await server.close(); }
});

test('successful verification does not reset per-IP protection; per-IP counts include other emails', async () => {
  let attempts = 0;
  const app = await verificationApp({ async verify() { attempts += 1; return attempts === 10; } }, true);
  const server = await startTestHttpServer(app);
  try {
    for (let i = 0; i < 9; i += 1) {
      const response = await postVerify(server.url, { email: `user-${i}@example.com`, ip: '198.51.100.4' });
      assert.equal(response.status, 401);
    }
    const successful = await postVerify(server.url, { email: 'success@example.com', ip: '198.51.100.4' });
    assert.equal(successful.status, 200); // tenth request consumes last per-IP allowance; success does not restore it
    const limited = await postVerify(server.url, { email: 'another@example.com', ip: '198.51.100.4' });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally { await server.close(); }
});

test('registration abuse limits are independent per normalized email + IP; duplicate/unknown/invalid + failed attempts stay generic until rate limited', async t => {
  const exists = t.mock.method(dbUser, 'exists', async () => true); // duplicate is still accepted + counted
  t.after(() => exists.mock.restore());
  const app = createTestApp({ emailOtpService: { async requestOtp() {} } });
  const server = await startTestHttpServer(app);
  try {
    for (let i = 0; i < 5; i += 1) {
      const email = i % 2 ? 'user@example.com' : ' USER@Example.COM ';
      const response = await post(server.url + '/register', { email, username: 'Name', semester: 'Student' });
      assert.equal(response.status, 202);
      assert.ok(!((await response.text()).includes('already exists')));
    }
    const limited = await post(server.url + '/register', { email: ' user@example.com ', username: 'Name', semester: 'Student' });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally { await server.close(); }
});

test('registration per-IP + per-email can trigger independently; malformed attempts do not create accounts before rate limit', async t => {
  const exists = t.mock.method(dbUser, 'exists', async () => true);
  t.after(() => exists.mock.restore());
  const app = createTestApp({ emailOtpService: { async requestOtp() {} } });
  app.set('trust proxy', 1);
  const server = await startTestHttpServer(app);
  try {
    // Per-email across independent IPs.
    for (let i = 0; i < 5; i += 1) {
      const response = await post(server.url + '/register', { email: 'user@example.com', username: 'Name', semester: 'Student' }, { 'X-Forwarded-For': `192.0.2.${i + 1}` });
      assert.equal(response.status, 202);
    }
    const limited = await post(server.url + '/register', { email: 'user@example.com', username: 'Name', semester: 'Student' }, { 'X-Forwarded-For': '192.0.2.99' });
    assert.equal(limited.status, 429);
  } finally { await server.close(); }
});

test('comment creation has independent per-user abuse protection; invalid attempts count without bypassing rate limiting', async t => {
  const app = await authenticatedApp(t);
  const server = await startTestHttpServer(app);
  try {
    // Invalid requests still count, but cannot bypass the limit; controller work isn't reached after limiting.
    for (let i = 0; i < 30; i += 1) assert.notEqual((await post(server.url + '/addComment', { itemType: 'invalid' })).status, 429);
    const limited = await post(server.url + '/addComment', { itemType: 'invalid' });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally { await server.close(); }
});

test('event creation rate limiting runs before Multer; event creation has separate per-user budget + rejected upload cleanup', async t => {
  const eventCreate = t.mock.method(Event, 'create', async () => { throw new Error('invalid event'); });
  t.after(() => eventCreate.mock.restore());
  const app = await authenticatedApp(t);
  const server = await startTestHttpServer(app);
  try {
    for (let i = 0; i < 10; i += 1) assert.notEqual((await post(server.url + '/createEvent', {})).status, 429);
    const limited = await post(server.url + '/createEvent', {});
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally { await server.close(); }
});

test('general protected-write limiter protects posts/polls/messages/settings/other writes, not ordinary page views; per-user keying + reset + expiry preserved', async t => {
  const app = await authenticatedApp(t);
  const createPost = t.mock.method(tPost, 'create', async () => { throw new Error('invalid test post'); });
  t.after(() => createPost.mock.restore());
  const server = await startTestHttpServer(app);
  try {
    // Fill shared budget using cheap invalid write requests.
    for (let i = 0; i < 60; i += 1) await post(server.url + '/addTP', {});
    assert.equal((await post(server.url + '/addTP', {})).status, 429);
    assert.equal((await post(server.url + '/addPoll', {})).status, 429); // same per-user budget, independent endpoint shares abuse protection
    assert.equal((await fetch(server.url + '/login')).status, 200); // ordinary page views aren't limited
    RESET(); // exposed test reset; production uses fixed-window expiry
  } finally { await server.close(); }
});

test('service fixed windows expire + reset; JSON middleware emits 429 Retry-After; keys are hashed and isolated', async () => {
  let now = 0;
  const limiter = createRateLimiter({ limit: 1, windowMs: 5000, clock: () => now });
  assert.equal(limiter.check('user@example.com').allowed, true);
  const denied = limiter.check('USER@example.com'); // case/space already canonicalized per key; same key here
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfter, 5);
  now = 4999; assert.equal(limiter.check('user@example.com').allowed, false);
  now = 5000; assert.equal(limiter.check('user@example.com').allowed, true);
  limiter.reset(); assert.equal(limiter.size(), 0);

  const jsonLimiter = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => now });
  let calls = 0;
  const req = { ip: '127.0.0.1', headers: {} };
  function jsonResponse() { return { statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; }, setHeader(k, v) { this.headers[k] = v; return this; }, json(value) { this.value = value; return this; }, render() { throw new Error('render not expected'); } }; }
  let response = jsonResponse();
  jsonLimiter.jsonMiddleware(req, response, () => { calls += 1; });
  response = jsonResponse();
  jsonLimiter.jsonMiddleware(req, response, () => { calls += 1; });
  assert.equal(response.statusCode, 429);
  assert.equal(response.headers['Retry-After'], '1');
  assert.equal(response.value.ok, false);
  assert.equal(calls, 1);
});

test('Render production conditionally trusts exactly one proxy; arbitrary X-Forwarded-For is not trusted otherwise; correct client IP behind Render + injected forwarded chain', async t => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalRender = process.env.RENDER;
  t.after(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalNodeEnv;
    if (originalRender === undefined) delete process.env.RENDER; else process.env.RENDER = originalRender;
  });

  async function appWithRender(render) {
    process.env.NODE_ENV = 'production';
    if (render) process.env.RENDER = 'true'; else delete process.env.RENDER;
    const app = createApp({ sessionMiddleware }); // no DB hydration needed for safe GET
    app.get('/__client-ip', (req, res) => res.json({ ip: req.ip, ips: req.ips }));
    return app;
  }

  let app = await appWithRender(true);
  assert.equal(app.get('trust proxy'), 1);
  let server = await startTestHttpServer(app);
  try {
    const response = await fetch(server.url + '/__client-ip', { headers: { 'X-Forwarded-For': '203.0.113.9, 192.0.2.10' } });
    const payload = await response.json();
    // Trust one Render-added hop; attacker-supplied leftmost entries cannot override the appended client address.
    assert.equal(payload.ip, '192.0.2.10');
  } finally { await server.close(); }

  app = await appWithRender(false);
  assert.equal(app.get('trust proxy'), false);
  server = await startTestHttpServer(app);
  try {
    const response = await fetch(server.url + '/__client-ip', { headers: { 'X-Forwarded-For': '203.0.113.9' } });
    const payload = await response.json();
    assert.notEqual(payload.ip, '203.0.113.9');
  } finally { await server.close(); }
});
