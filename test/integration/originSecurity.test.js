'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApp } = require('../../appFactory');
const { startTestHttpServer } = require('../helpers/httpServer');
const {
  ORIGIN_REJECTED_MESSAGE,
  canonicalOrigin,
  trustedRequestOrigin,
  isRequestOriginAllowed,
  originSecurity,
  socketIoAllowRequest
} = require('../../middleware/originSecurity');

const CSRF = 'a'.repeat(64);

function sessionMiddleware(req, res, next) {
  req.session = { csrfToken: CSRF, save(callback) { callback(null); }, regenerate(callback) { callback(null); }, destroy(callback) { callback(null); } };
  next();
}

function baseReq(headers = {}) {
  return { protocol: 'https', socket: { encrypted: true }, headers: { host: 'example.com', ...headers } };
}

test('canonical origin + referer parsing accepts exact same-origin; rejects malformed/null/cross-origin/userinfo/path/query/fragment', () => {
  assert.equal(canonicalOrigin('https://example.com'), 'https://example.com');
  assert.equal(canonicalOrigin('http://example.com:3000'), 'http://example.com:3000');
  assert.equal(canonicalOrigin('https://example.com'), trustedRequestOrigin(baseReq(), { trustProxy: true }));

  for (const value of [
    null, undefined, '', ' ', 'null', 'NULL', 'null ', '*', 'not a url', 'example.com', 'https://', 'https://example.com/',
    'https://example.com/path', 'https://example.com?x=1', 'https://example.com#x', 'https://example.com https://evil.example',
    'https://user@example.com', 'https://user:pass@example.com', 'javascript:alert(1)', 'file://example.com', 'ws://example.com',
    'ftp://example.com', 'https://example.com\\@evil.example', 'https://example.com\nevil.example'
  ]) assert.equal(canonicalOrigin(value), null, JSON.stringify(value));

  assert.equal(canonicalOrigin('https://example.com/path?x=1#frag', { referer: true }), 'https://example.com');
  assert.equal(canonicalOrigin('https://example.com', { referer: true }), 'https://example.com');
  assert.equal(canonicalOrigin('https://example.com/path', { referer: true }), 'https://example.com');
  for (const value of [null, undefined, '', ' ', 'null', 'NULL', '*', 'not a url', 'https://', 'https://example.com@evil.example', 'https://user@example.com', 'https://example.com\\@evil.example', 'javascript:alert(1)']) {
    assert.equal(canonicalOrigin(value, { referer: true }), null, JSON.stringify(value));
  }
});

test('Origin + Referer reject leading/trailing spaces and tabs; unpadded valid values still work', () => {
  const invalidPadding = [
    ' https://example.com', 'https://example.com ', '\thttps://example.com', 'https://example.com\t',
    ' \thttps://example.com\t ', '\thttps://example.com\t', ' https://example.com '
  ];

  for (const value of invalidPadding) {
    assert.equal(canonicalOrigin(value), null, JSON.stringify(value));
    assert.equal(canonicalOrigin(value, { referer: true }), null, JSON.stringify(value));
    assert.equal(isRequestOriginAllowed(baseReq({ origin: value })), false, JSON.stringify(value));
    assert.equal(isRequestOriginAllowed(baseReq({ referer: `${value.replace('https://example.com', 'https://example.com/login')}` })), false, JSON.stringify(value));
  }

  assert.equal(canonicalOrigin('https://example.com'), 'https://example.com');
  assert.equal(canonicalOrigin('https://example.com/path', { referer: true }), 'https://example.com');
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://example.com' })), true);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://example.com/login' })), true);
});

test('request Origin + Referer validation: matching allowed; cross-origin + malformed rejected; Origin wins; absent requires later CSRF', () => {
  const matchingOrigin = baseReq({ origin: 'https://example.com' });
  assert.equal(isRequestOriginAllowed(matchingOrigin), true);
  assert.equal(isRequestOriginAllowed(matchingOrigin, { trustProxy: true }), true);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://evil.example' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://example.com.evil.example' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'http://example.com' })), false); // actual protocol is https
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://example.com:444' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://example.com:443' })), false); // actual origin omits default :443, supplied explicit :443 canonicalizes, but raw canonical check rejects it
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://example.com.' })), false);

  for (const origin of [null, '', ' ', 'null', 'NULL', '*', 'not a url', 'https://example.com/path', 'https://example.com?x', 'https://example.com#x', 'https://example.com/', 'https://user@example.com', 'javascript:alert(1)', 'https://example.com https://evil.example']) {
    assert.equal(isRequestOriginAllowed(baseReq({ origin })), false, JSON.stringify(origin));
  }

  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://example.com/login' })), true);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://example.com/path?x=1#frag' })), true);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://example.com' })), true);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://evil.example/login' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://example.com.evil.example' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://example.com@evil.example' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'not a url' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: null })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: '' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'null' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://example.com\\@evil.example' })), false);

  // Supplied Origin disables Referer fallback; invalid Origin cannot be rescued by matching Referer.
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://evil.example', referer: 'https://example.com' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: null, referer: 'https://example.com' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'not a url', referer: 'https://example.com' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: 'https://evil.example', origin: undefined })), false); // supplied property value undefined means absent in JS; Referer is checked
  assert.equal(isRequestOriginAllowed(baseReq({})), true); // neither header: existing CSRF remains required separately
  assert.equal(isRequestOriginAllowed(baseReq({ referer: undefined })), true);
});

test('origin checks include explicitly supplied invalid headers + safe methods; trusted origin uses only Host + trusted scheme', () => {
  assert.equal(isRequestOriginAllowed(baseReq({ origin: undefined })), true);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: '' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ origin: ' ' })), false);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: undefined })), true);
  assert.equal(isRequestOriginAllowed(baseReq({ referer: ' ' })), false);

  // No X-Forwarded-Host or arbitrary X-Forwarded-Proto values can replace Host/scheme.
  assert.equal(isRequestOriginAllowed(baseReq({ origin: 'https://example.com', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' })), true);
  assert.equal(isRequestOriginAllowed({ protocol: 'http', headers: { host: 'example.com', origin: 'https://example.com', 'x-forwarded-host': 'example.com', 'x-forwarded-proto': 'https' } }), false);
  assert.equal(isRequestOriginAllowed({ headers: { host: 'example.com', origin: 'https://example.com', 'x-forwarded-proto': 'https' }, socket: { encrypted: false } }), false);
  assert.equal(trustedRequestOrigin(baseReq({ 'x-forwarded-host': 'evil.example' })), 'https://example.com'); // X-Forwarded-Host cannot change matching

  // X-Forwarded-Proto is consulted only when existing trustProxy=1 was explicitly passed; X-Forwarded-Host remains ignored.
  const rawTlsProxy = { headers: { host: 'example.com', origin: 'https://example.com', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' }, socket: { encrypted: false } };
  assert.equal(isRequestOriginAllowed(rawTlsProxy), false);
  assert.equal(isRequestOriginAllowed(rawTlsProxy, { trustProxy: true }), true);
  assert.equal(isRequestOriginAllowed({ ...rawTlsProxy, headers: { ...rawTlsProxy.headers, origin: 'https://evil.example' } }, { trustProxy: true }), false);

  // Malformed Host cannot silently produce a trusted origin.
  for (const host of ['', 'evil.com/path', 'evil.com?x', 'evil.com#x', 'evil.com\\x', 'evil.com@example.com', 'evil.com,example.com', 'evil.com example.com', 'evil.com:abc']) {
    assert.equal(trustedRequestOrigin(baseReq({ host, origin: 'https://example.com' })), null, host);
    assert.equal(isRequestOriginAllowed(baseReq({ host, origin: 'https://example.com' })), false, host);
  }

  const safeMethods = [];
  originSecurity(baseReq({ origin: 'https://evil.example', method: 'x' }).headers ? { method: 'GET', headers: { origin: 'https://evil.example' } } : null, { status() { throw new Error('not called'); } }, () => safeMethods.push('GET'));
  assert.deepEqual(safeMethods, ['GET']);
});

test('real Express POST/PUT/PATCH/DELETE origin checks + valid/invalid Origin + Referer + CSRF; no CORS; safe methods unaffected', async () => {
  const app = createApp({ sessionMiddleware });
  app.post('/__origin', (req, res) => res.json({ ok: true }));
  app.put('/__origin', (req, res) => res.sendStatus(200));
  app.patch('/__origin', (req, res) => res.sendStatus(200));
  app.delete('/__origin', (req, res) => res.sendStatus(200));
  app.get('/__origin', (req, res) => res.sendStatus(200));
  app.options('/__origin', (req, res) => res.sendStatus(204));

  const server = await startTestHttpServer(app);
  const appOrigin = server.url;

  async function post(headers = {}, method = 'POST') {
    return fetch(server.url + '/__origin', {
      method,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': CSRF, ...headers },
      body: `_csrf=${CSRF}`
    });
  }

  try {
    // Same-origin Origin + valid CSRF accepted.
    let response = await post({ Origin: appOrigin });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    await response.arrayBuffer();

    // Origin + Referer + neither cases; CSRF still applies.
    response = await post({ Origin: appOrigin, Referer: 'https://evil.example/' });
    assert.equal(response.status, 200); await response.arrayBuffer(); // Origin takes precedence
    response = await post({ Referer: appOrigin + '/login?x=1' });
    assert.equal(response.status, 200); await response.arrayBuffer();
    response = await post({}); // no Origin/Referer: not auto-trusted, valid CSRF accepts
    assert.equal(response.status, 200); await response.arrayBuffer();

    // Reuse helper but omit CSRF header + body token for no-header cases.
    response = await fetch(server.url + '/__origin', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    assert.equal(response.status, 403);
    assert.ok((await response.text()).includes('Invalid or missing CSRF token.'));

    response = await fetch(server.url + '/__origin', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: appOrigin }, body: '' });
    assert.equal(response.status, 403);
    assert.ok((await response.text()).includes('Invalid or missing CSRF token.'));

    response = await fetch(server.url + '/__origin', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': CSRF }, body: `_csrf=${CSRF}` });
    assert.equal(response.status, 200); await response.arrayBuffer(); // neither header + valid CSRF

    response = await fetch(server.url + '/__origin', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': 'b'.repeat(64), Origin: appOrigin }, body: `_csrf=${'b'.repeat(64)}` });
    assert.equal(response.status, 403);
    assert.ok((await response.text()).includes('Invalid or missing CSRF token.'));

    // Cross-origin + malformed + null + forged forwarding headers rejected even with valid CSRF.
    for (const origin of ['https://evil.example', 'null', 'NULL', '', 'not a url', 'https://example.com/path', 'https://example.com?x', 'https://example.com#x', 'https://example.com ', 'https://user@example.com', 'javascript:alert(1)', `https://${new URL(appOrigin).hostname}.evil.example`, `https://evil.example ${appOrigin}`]) {
      response = await post({ Origin: origin, 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'https' });
      assert.equal(response.status, 403, origin);
      assert.ok((await response.text()).includes(ORIGIN_REJECTED_MESSAGE));
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }

    // Referer rejection + fallback cross-origin/malformed/null + CSRF remains.
    for (const referer of ['https://evil.example/', 'null', 'not a url', 'https://example.com@evil.example', `${appOrigin.replace('http://', 'http://user@')}`]) {
      response = await post({ Referer: referer });
      assert.equal(response.status, 403, referer); await response.text();
    }
    response = await post({ Referer: '' }); // Fetch may send empty value; supplied invalid Referer rejects.
    assert.equal(response.status, 403); await response.text();

    // Forged forwarding headers cannot change trusted request origin; disabled proxy trust.
    response = await post({ Origin: 'https://evil.example', 'X-Forwarded-Host': new URL(appOrigin).host, 'X-Forwarded-Proto': 'https' });
    assert.equal(response.status, 403); await response.text();
    response = await post({ Origin: appOrigin, 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'https' });
    assert.equal(response.status, 200); await response.arrayBuffer();

    // State-changing method scope.
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      response = await post({ Origin: 'https://evil.example' }, method);
      assert.equal(response.status, 403, method); await response.text();
      response = await post({ Origin: appOrigin }, method);
      assert.equal(response.status, 200, method); await response.arrayBuffer();
    }

    // Safe GET + CORS preflight aren’t blocked by Origin policy and receive no CORS allow header.
    response = await fetch(server.url + '/__origin', { headers: { Origin: 'https://evil.example' } });
    assert.equal(response.status, 200); await response.arrayBuffer();
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    response = await fetch(server.url + '/__origin', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(response.headers.get('access-control-allow-origin'), null); await response.arrayBuffer();
  } finally { await server.close(); }
});

function socketReq(headers = {}, protocol = 'https') {
  return { protocol, socket: { encrypted: protocol === 'https' }, headers: { host: 'example.com', ...headers } };
}

function socketCheck(req, trustProxy = false) {
  return new Promise((resolve, reject) => {
    socketIoAllowRequest(req, (error, success) => error ? reject(error) : resolve(success), { trustProxy });
  });
}

test('Socket.IO handshake Origin/Referer validation matches HTTP; missing headers preserve existing session + authentication; no wildcard CORS', async () => {
  assert.equal(await socketCheck(socketReq({ origin: 'https://example.com' })), true);
  assert.equal(await socketCheck(socketReq({ origin: 'https://example.com/path' })), false); // Socket.IO Origin itself must be an origin
  assert.equal(await socketCheck(socketReq({ origin: 'https://evil.example' })), false);
  assert.equal(await socketCheck(socketReq({ origin: 'null' })), false);
  assert.equal(await socketCheck(socketReq({ origin: null })), false);
  assert.equal(await socketCheck(socketReq({ origin: '' })), false);
  assert.equal(await socketCheck(socketReq({ origin: 'not a url' })), false);
  assert.equal(await socketCheck(socketReq({ origin: 'NULL' })), false);
  assert.equal(await socketCheck(socketReq({ origin: 'https://example.com/' })), false);
  assert.equal(await socketCheck(socketReq({ origin: 'https://user@example.com' })), false);
  assert.equal(await socketCheck(socketReq({ origin: 'https://example.com', 'x-forwarded-host': 'evil.example' })), true);
  assert.equal(await socketCheck(socketReq({ origin: 'https://example.com', 'x-forwarded-proto': 'http' })), true); // actual req.protocol is trusted, not raw XFP

  assert.equal(await socketCheck(socketReq({ referer: 'https://example.com/socket.io/' })), true);
  assert.equal(await socketCheck(socketReq({ referer: 'https://evil.example/socket.io/' })), false);
  assert.equal(await socketCheck(socketReq({ referer: 'not a url' })), false);
  assert.equal(await socketCheck(socketReq({ referer: null })), false);
  assert.equal(await socketCheck(socketReq({ referer: 'null' })), false);
  assert.equal(await socketCheck(socketReq({ referer: '' })), false);
  assert.equal(await socketCheck(socketReq({ origin: 'https://evil.example', referer: 'https://example.com' })), false);
  assert.equal(await socketCheck(socketReq({ origin: null, referer: 'https://example.com' })), false);

  assert.equal(await socketCheck(socketReq({})), true); // no browser Origin/Referer: existing session + Socket.IO auth still applies
  assert.equal(await socketCheck(socketReq({ referer: undefined })), true);

  // Same construction as server.js; no cors option or Access-Control-Allow-Origin output.
  const { createForumServer } = require('../../server');
  const forumServer = createForumServer({ sessionMiddleware });
  try {
    const allowRequest = forumServer.io.engine.opts.allowRequest;
    assert.equal(typeof allowRequest, 'function');
    assert.ok(!forumServer.io.engine.opts.cors); // disabled/false; no wildcard CORS settings
    assert.ok(!forumServer.io.opts.cors); // disabled/false; no wildcard or cross-origin CORS settings
    let result;
    await new Promise(resolve => allowRequest(socketReq({ origin: 'https://evil.example' }), (error, success) => { result = { error, success }; resolve(); }));
    assert.deepEqual(result, { error: null, success: false });
  } finally { await forumServer.io.close(); }
});
