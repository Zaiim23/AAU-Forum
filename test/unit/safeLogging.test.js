'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { logSafeError, redactSensitive, safeErrorDetails } = require('../../services/safeLogging');

const OTP = '123456';
const OTP_HASH = 'a'.repeat(64);
const CSRF_TOKEN = 'b'.repeat(64);
const SESSION_ID = 'session-id-secret';
const COOKIE_VALUE = `aau-forum.sid=s%3A${SESSION_ID}.signature`;
const PASSWORD = 'hunter2';
const SESSION_SECRET = 'c'.repeat(32);
const EMAIL = 'user@example.com';
const MONGODB_URI = 'mongodb://db-user:db-password@cluster.example.com/aau-forum';
const USER_ID = '0123456789abcdef01234567';

function sensitiveMessage() {
  return [
    `OTP ${OTP}`,
    `otp=${OTP}`,
    `otpCode=${OTP}`,
    `otpHash=${OTP_HASH}`,
    `sessionID=${SESSION_ID}`,
    `sessionId=${SESSION_ID}`,
    `session_id=${SESSION_ID}`,
    `_csrf=${CSRF_TOKEN}`,
    `csrfToken=${CSRF_TOKEN}`,
    `X-CSRF-Token: ${CSRF_TOKEN}`,
    `Cookie: ${COOKIE_VALUE}`,
    `Set-Cookie: ${COOKIE_VALUE}; Path=/; HttpOnly`,
    `password=${PASSWORD}`,
    `secret=${SESSION_SECRET}`,
    `SESSION_SECRET=${SESSION_SECRET}`,
    `email=${EMAIL}`,
    EMAIL,
    `userId=${USER_ID}`,
    `MONGODB_URI=${MONGODB_URI}`,
    MONGODB_URI
  ].join('; ');
}

test('logSafeError emits only sanitized scalar diagnostics; no secrets or complete request/session/error payloads', () => {
  let output = [];
  const originalConsoleError = console.error;
  console.error = (...args) => output.push(args);
  try {
    const error = new Error(`${sensitiveMessage()}; cause=${PASSWORD}`);
    error.name = `Error sessionID=${SESSION_ID}`;
    error.code = `FAILED sessionID=${SESSION_ID}`;
    error.type = `internal sessionID=${SESSION_ID}`;
    error.status = 500;
    error.stack = `${error.stack || ''}\n${sensitiveMessage()}`;
    error.body = { otp: OTP, csrfToken: CSRF_TOKEN, password: PASSWORD, email: EMAIL };
    error.headers = { cookie: COOKIE_VALUE, authorization: SESSION_SECRET, 'x-csrf-token': CSRF_TOKEN };
    error.cookies = { 'aau-forum.sid': SESSION_ID };
    error.session = { user: { _id: USER_ID }, csrfToken: CSRF_TOKEN, notificationCount: 1 };
    error.sessionID = SESSION_ID;
    error.sessionId = SESSION_ID;
    error.req = { session: error.session, body: error.body, headers: error.headers };
    error.res = { headers: { 'set-cookie': COOKIE_VALUE } };
    error.request = error.req;
    error.response = error.res;
    error.cause = new Error(`${PASSWORD} ${OTP} ${SESSION_SECRET}`);
    error.otp = OTP;
    error.otpHash = OTP_HASH;
    error.password = PASSWORD;
    error.csrfToken = CSRF_TOKEN;
    error.secret = SESSION_SECRET;

    logSafeError('Security failure', error);
  } finally { console.error = originalConsoleError; }

  assert.equal(output.length, 1);
  assert.equal(output[0][0], 'Security failure');
  assert.deepEqual(Object.keys(output[0][1]).sort(), ['code', 'message', 'name', 'stack', 'status', 'type'].sort());
  const serialized = JSON.stringify(output);

  const forbiddenValues = [
    OTP, OTP_HASH, CSRF_TOKEN, SESSION_ID, COOKIE_VALUE, `s%3A${SESSION_ID}`, PASSWORD,
    SESSION_SECRET, EMAIL, MONGODB_URI, USER_ID, 'db-password', 'db-user'
  ];
  for (const secret of forbiddenValues) assert.equal(serialized.includes(secret), false, `secret leaked: ${secret}`);

  for (const rawField of ['"body"', '"headers"', '"cookies"', '"session"', '"sessionID"', '"sessionId"', '"req"', '"request"', '"res"', '"response"', '"cause"', '"otp"', '"otpHash"', '"password"', '"csrfToken"']) {
    assert.equal(serialized.includes(rawField), false, `raw field emitted: ${rawField}`);
  }
});

test('truncate appends the intended Unicode ellipsis without mojibake', () => {
  const maxMessageLength = 2000; // MAX_MESSAGE_LENGTH in safeLogging.js
  const truncated = safeErrorDetails(new Error('x'.repeat(maxMessageLength + 500))).message;
  assert.equal(truncated, `${'x'.repeat(maxMessageLength)}…`);
  assert.ok(truncated.endsWith('…'));
  assert.equal(truncated.includes('â€¦'), false);
});

test('redactSensitive handles JSON, header, cookie, MongoDB, session, CSRF, OTP, email, password, secret forms', () => {
  const value = sensitiveMessage();
  const redacted = redactSensitive(value);
  assert.equal(redacted.includes(OTP), false); // six-digit codes are conservatively redacted
  assert.equal(redacted.includes(OTP_HASH), false);
  assert.equal(redacted.includes(CSRF_TOKEN), false);
  assert.equal(redacted.includes(SESSION_ID), false);
  assert.equal(redacted.includes(PASSWORD), false);
  assert.equal(redacted.includes(SESSION_SECRET), false);
  assert.equal(redacted.includes(EMAIL), false);
  assert.equal(redacted.includes(MONGODB_URI), false);
});

test('async Express rejection reaches safe 500 + sanitized logging without secret echo', async t => {
  const { createApp } = require('../../appFactory');
  const { startTestHttpServer } = require('../helpers/httpServer');
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  const csrf = 'a'.repeat(64);
  const app = createApp({
    sessionMiddleware(req, res, next) {
      req.session = { csrfToken: csrf, save(callback) { callback(null); }, regenerate(callback) { callback(null); }, destroy(callback) { callback(null); } };
      next();
    }
  });
  const appFactoryErrorHandler = app.router.stack.pop();
  app.post('/__async-reject', async () => {
    const error = new Error(sensitiveMessage());
    error.body = { otp: OTP, password: PASSWORD };
    error.session = { csrfToken: CSRF_TOKEN };
    error.headers = { cookie: COOKIE_VALUE };
    error.cookie = COOKIE_VALUE;
    error.cause = new Error(`password=${PASSWORD}`);
    throw error;
  });
  app.router.stack.push(appFactoryErrorHandler);

  const server = await startTestHttpServer(app);
  let response;
  try {
    response = await fetch(server.url + '/__async-reject', {
      method: 'POST', headers: { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }, body: JSON.stringify({ _csrf: csrf })
    });
    const body = await response.text();
    assert.equal(response.status, 500);
    assert.ok(body.includes('Something went wrong. Please try again.'));
    const serializedResponse = body;
    for (const secret of [OTP, OTP_HASH, CSRF_TOKEN, SESSION_ID, PASSWORD, SESSION_SECRET, EMAIL, MONGODB_URI]) {
      assert.equal(serializedResponse.includes(secret), false, `response leaked ${secret}`);
    }
  } finally { await server.close(); }

  const serializedLogs = JSON.stringify(logs);
  assert.equal(logs.length, 1);
  for (const secret of [OTP, OTP_HASH, CSRF_TOKEN, SESSION_ID, PASSWORD, SESSION_SECRET, EMAIL, MONGODB_URI]) {
    assert.equal(serializedLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test('safe error-page rendering failure returns non-disclosing safe fallback + sanitized log', async t => {
  const { createApp } = require('../../appFactory');
  const { startTestHttpServer } = require('../helpers/httpServer');
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  const app = createApp({ sessionMiddleware(req, res, next) { req.session = {}; next(); } });
  const appFactoryErrorHandler = app.router.stack.pop();
  app.get('/__render-failure', () => { throw new Error(`original password=${PASSWORD}`); });
  app.router.stack.push(appFactoryErrorHandler);
  app.render = (view, locals, callback) => callback(new Error(`render password=${PASSWORD} sessionID=${SESSION_ID}`));

  const server = await startTestHttpServer(app);
  let response;
  let body;
  try {
    response = await fetch(server.url + '/__render-failure');
    body = await response.text();
  } finally { await server.close(); }

  assert.equal(response.status, 500);
  assert.match(response.headers.get('content-type') || '', /^text\/plain/);
  assert.equal(body, 'Something went wrong. Please try again.');
  assert.equal(body.includes(PASSWORD), false);
  assert.equal(body.includes(SESSION_ID), false);
  assert.ok(!body.includes('at '), 'no stack trace');
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(PASSWORD), false);
  assert.equal(serializedLogs.includes(SESSION_ID), false);
});

test('safe error rendering handles synchronous render throws as safe fallback', async t => {
  const { createApp } = require('../../appFactory');
  const { startTestHttpServer } = require('../helpers/httpServer');
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  const app = createApp({ sessionMiddleware(req, res, next) { req.session = {}; next(); } });
  const appFactoryErrorHandler = app.router.stack.pop();
  app.get('/__render-sync-failure', () => { throw new Error('original'); });
  app.router.stack.push(appFactoryErrorHandler);
  app.render = () => { throw new Error(`render password=${PASSWORD}`); };

  const server = await startTestHttpServer(app);
  let response;
  let body;
  try { response = await fetch(server.url + '/__render-sync-failure'); body = await response.text(); }
  finally { await server.close(); }
  assert.equal(response.status, 500);
  assert.equal(body, 'Something went wrong. Please try again.');
  assert.equal(JSON.stringify(logs).includes(PASSWORD), false);
});

test('safeErrorDetails tolerates malformed errors + throwing getters + non-errors; no secret-bearing properties are read for output', () => {
  const malformed = { name: null, message: null, stack: null };
  assert.equal(safeErrorDetails(null).name, 'Error');
  assert.equal(safeErrorDetails(undefined).message, 'Unknown error');
  assert.ok(!JSON.stringify(safeErrorDetails(`password=${PASSWORD}`)).includes(PASSWORD));
  assert.equal(safeErrorDetails(123).message, '123');
  assert.deepEqual(safeErrorDetails(malformed).name, 'Error');

  const throwing = {};
  Object.defineProperty(throwing, 'message', { get() { throw new Error('getter secret'); } });
  Object.defineProperty(throwing, 'name', { get() { throw new Error('getter secret'); } });
  Object.defineProperty(throwing, 'stack', { get() { throw new Error('getter secret'); } });
  Object.defineProperty(throwing, 'body', { get() { throw new Error('body getter secret'); } });
  Object.defineProperty(throwing, 'session', { get() { throw new Error('session getter secret'); } });
  Object.defineProperty(throwing, 'cookie', { get() { throw new Error('cookie getter secret'); } });
  assert.doesNotThrow(() => safeErrorDetails(throwing));

  let logged = false;
  const originalConsoleError = console.error;
  console.error = () => { throw new Error('logger failure'); };
  try { logSafeError('safe event', new Error(`password=${PASSWORD}`)); logged = true; }
  finally { console.error = originalConsoleError; }
  assert.equal(logged, true); // logger failures cannot create a secondary server failure
});
