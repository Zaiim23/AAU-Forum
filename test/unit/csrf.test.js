'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  CSRF_SESSION_KEY,
  CSRF_TOKEN_LENGTH,
  generateCsrfToken,
  isValidCsrfToken,
  csrfTokensEqual
} = require('../../services/csrfService');
const { csrfProtection, getSubmittedCsrfToken } = require('../../middleware/csrf');

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);

function createResponse() {
  return {
    locals: {},
    statusCode: 200,
    renderCalls: [],
    status(code) { this.statusCode = code; return this; },
    render(view, locals) { this.renderCalls.push({ view, locals }); return this; }
  };
}

function createRequest(overrides = {}) {
  return {
    method: 'GET',
    session: {},
    headers: {},
    body: {},
    ...overrides
  };
}

test('CSRF token is cryptographically random, correctly formatted, and persisted in session', t => {
  const randomBytes = t.mock.method(crypto, 'randomBytes', size => {
    assert.equal(size, 32);
    return Buffer.alloc(32, 0xab);
  });
  t.after(() => randomBytes.mock.restore());

  const token = generateCsrfToken();
  assert.equal(token, 'ab'.repeat(32));
  assert.equal(token.length, CSRF_TOKEN_LENGTH);
  assert.equal(isValidCsrfToken(token), true);
  assert.equal(isValidCsrfToken(token.toUpperCase()), false);
  assert.equal(isValidCsrfToken(token.slice(1)), false);
  assert.equal(isValidCsrfToken(token + 'a'), false);
  assert.equal(isValidCsrfToken(`${token.slice(0, 63)}g`), false);

  const req = createRequest();
  const res = createResponse();
  let nextCalls = 0;

  csrfProtection(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 1);
  assert.equal(req.session[CSRF_SESSION_KEY], token);
  assert.equal(res.locals.csrfToken, token);

  // Same session reuses its persisted token on subsequent safe requests.
  const res2 = createResponse();
  csrfProtection(createRequest({ session: req.session }), res2, () => {});
  assert.equal(res2.locals.csrfToken, token);
});

test('CSRF token is exposed to views through res.locals.csrfToken', () => {
  const req = createRequest({ session: { [CSRF_SESSION_KEY]: TOKEN_A } });
  const res = createResponse();

  csrfProtection(req, res, () => {});

  assert.equal(res.locals.csrfToken, TOKEN_A);
});

test('correct CSRF token is accepted through _csrf body for ordinary URL-encoded/JSON submissions', () => {
  for (const body of [{ _csrf: TOKEN_A }, { other: 'x', _csrf: TOKEN_A }]) {
    const req = createRequest({ method: 'POST', session: { [CSRF_SESSION_KEY]: TOKEN_A }, body });
    const res = createResponse();
    let nextCalls = 0;

    csrfProtection(req, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 1);
    assert.equal(res.statusCode, 200);
  }
});

test('correct CSRF token is accepted through X-CSRF-Token header', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const req = createRequest({
      method,
      session: { [CSRF_SESSION_KEY]: TOKEN_A },
      headers: { 'x-csrf-token': TOKEN_A },
      body: undefined
    });
    const res = createResponse();
    let nextCalls = 0;

    csrfProtection(req, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 1, method);
  }
});

test('missing malformed incorrect CSRF tokens are rejected with safe HTTP 403', () => {
  const invalid = [
    undefined,
    null,
    '',
    'x',
    TOKEN_B,
    TOKEN_A.toUpperCase(),
    TOKEN_A.slice(0, -1),
    `${TOKEN_A}a`,
    `${TOKEN_A.slice(0, 63)}g`,
    [`${TOKEN_A}`],
    123
  ];

  for (const value of invalid) {
    const req = createRequest({ method: 'POST', session: { [CSRF_SESSION_KEY]: TOKEN_A }, body: { _csrf: value } });
    const res = createResponse();
    let nextCalls = 0;

    csrfProtection(req, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 0, String(value));
    assert.equal(res.statusCode, 403, String(value));
    assert.deepEqual(res.renderCalls, [{ view: 'error', locals: { error: 'Invalid or missing CSRF token.' } }]);
    assert.ok(!JSON.stringify(res.renderCalls).includes(TOKEN_A));
    assert.ok(!JSON.stringify(res.renderCalls).includes(TOKEN_B));
  }

  // Invalid session token cannot match.
  const req = createRequest({ method: 'POST', session: { [CSRF_SESSION_KEY]: 'not-valid' }, body: { _csrf: TOKEN_A } });
  const res = createResponse();
  csrfProtection(req, res, () => {});
  assert.equal(res.statusCode, 403);
});

test('constant-time comparison is used only after format and equal byte length validation', t => {
  const calls = [];
  const timingSafeEqual = t.mock.method(crypto, 'timingSafeEqual', (a, b) => {
    calls.push({ a: a.toString('utf8'), b: b.toString('utf8'), lengths: [a.length, b.length] });
    return true;
  });
  t.after(() => timingSafeEqual.mock.restore());

  assert.equal(csrfTokensEqual(TOKEN_A, TOKEN_B), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lengths[0], calls[0].lengths[1]);
  assert.equal(calls[0].a.length, 64);

  const before = calls.length;
  assert.equal(csrfTokensEqual(TOKEN_A, 'bad'), false);
  assert.equal(csrfTokensEqual('bad', TOKEN_B), false);
  assert.equal(csrfTokensEqual(TOKEN_A, TOKEN_B + 'x'), false);
  assert.equal(csrfTokensEqual(TOKEN_A, TOKEN_B.toUpperCase()), false);
  assert.equal(csrfTokensEqual(null, TOKEN_B), false);
  assert.equal(csrfTokensEqual(TOKEN_A, null), false);
  assert.equal(calls.length, before); // timingSafeEqual is not called for invalid format/length
});

test('safe methods do not require CSRF tokens', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const req = createRequest({ method, session: { [CSRF_SESSION_KEY]: TOKEN_A }, body: {} });
    const res = createResponse();
    let nextCalls = 0;

    csrfProtection(req, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 1, method);
    assert.equal(res.statusCode, 200);
  }
});

test('all state-changing methods are protected', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const req = createRequest({ method, session: { [CSRF_SESSION_KEY]: TOKEN_A }, body: {} });
    const res = createResponse();
    let nextCalls = 0;

    csrfProtection(req, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 0, method);
    assert.equal(res.statusCode, 403, method);
  }
});

test('submitted token extraction accepts only strings and does not read query fields', () => {
  assert.equal(getSubmittedCsrfToken(createRequest({ headers: { 'x-csrf-token': TOKEN_A }, body: { _csrf: TOKEN_B } })), TOKEN_A);
  assert.equal(getSubmittedCsrfToken(createRequest({ body: { _csrf: TOKEN_A } })), TOKEN_A);
  assert.equal(getSubmittedCsrfToken(createRequest({ body: { _csrf: [TOKEN_A] } })), null);
  assert.equal(getSubmittedCsrfToken(createRequest({ query: { _csrf: TOKEN_A }, body: {} })), null);
  assert.equal(getSubmittedCsrfToken(createRequest({ headers: { 'x-csrf-token': [TOKEN_A] } })), null);
  assert.equal(getSubmittedCsrfToken(createRequest({ body: undefined })), null);
});
