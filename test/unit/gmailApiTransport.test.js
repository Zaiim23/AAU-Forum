'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  API_REQUEST_FAILED,
  GMAIL_SEND_ENDPOINT,
  INVALID_CONFIGURATION,
  INVALID_MESSAGE,
  buildMimeMessage,
  createGmailApiTransport,
  encodeBase64Url,
  encodeMimeHeaderValue
} = require('../../services/gmailApiTransport');

const FROM = 'aauforum.dk@gmail.com';
const TO = 'student@example.com';
const SUBJECT = 'Your AAU-Forum login code';
const TEXT = 'Your one-time login code is 123456.';
const PROVIDER_SECRET = 'test-provider-secret OTP=123456 refresh-token access-token message-contents';

function message(overrides = {}) {
  return { to: TO, from: FROM, subject: SUBJECT, text: TEXT, ...overrides };
}

function oauth2Client(overrides = {}) {
  return {
    async getAccessToken() { return { token: 'test-access-token' }; },
    ...overrides
  };
}

function assertTransportError(error, code, forbidden = []) {
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'GmailApiTransportError');
  assert.equal(error.code, code);
  assert.equal(error.cause, undefined);
  assert.ok(!('originalError' in error));
  assert.ok(!('providerError' in error));
  const serialized = `${error.message}\n${error.stack || ''}`;
  for (const secret of forbidden) assert.equal(serialized.includes(secret), false);
  return true;
}

function silenceConsole(t) {
  const output = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, method, (...args) => output.push([method, ...args]));
  }
  return output;
}

function mimePlainBody(mime) {
  const body = mime.split('\r\n\r\n')[1] || '';
  return Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

test('Gmail transport sends one base64url-encoded valid MIME message to users.messages.send using OAuth2Client access tokens', async () => {
  const requests = [];
  let tokenRequests = 0;
  const client = oauth2Client({ async getAccessToken() { tokenRequests++; return { token: 'test-access-token' }; } });
  const transport = createGmailApiTransport({
    oauth2Client: client,
    async fetchImpl(url, options) { requests.push({ url, options }); return { ok: true, status: 200, body: PROVIDER_SECRET }; }
  });

  const result = await transport.send(message({ html: '<p>Hello <strong>student</strong></p>', replyTo: 'Support@Example.com' }));

  assert.equal(result, undefined);
  assert.equal(tokenRequests, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, GMAIL_SEND_ENDPOINT);
  assert.equal(requests[0].url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-access-token');
  assert.equal(requests[0].options.headers['Content-Type'], 'application/json');

  const apiPayload = JSON.parse(requests[0].options.body);
  assert.deepEqual(Object.keys(apiPayload), ['raw']);
  assert.equal(/^[A-Za-z0-9_-]+$/.test(apiPayload.raw), true);
  assert.equal(apiPayload.raw.includes('='), false);
  assert.equal(apiPayload.raw.includes('+'), false);
  assert.equal(apiPayload.raw.includes('/'), false);

  const mime = Buffer.from(apiPayload.raw, 'base64url').toString('utf8');
  assert.ok(mime.startsWith(`From: ${FROM}\r\n`));
  assert.ok(mime.includes(`To: ${TO}\r\n`));
  assert.ok(mime.includes('MIME-Version: 1.0\r\n'));
  assert.ok(mime.includes('Reply-To: Support@Example.com\r\n'));
  assert.ok(mime.includes('Content-Type: multipart/alternative; boundary="'));
  assert.ok(mime.includes('Content-Type: text/plain; charset="UTF-8"'));
  assert.ok(mime.includes('Content-Type: text/html; charset="UTF-8"'));
  assert.ok(mime.includes('Content-Transfer-Encoding: base64'));
  assert.equal(mime.includes(TEXT), false); // Payload content is base64 inside MIME.
});

test('MIME construction uses safe validated headers, UTF-8 encoded subjects, base64 body, CRLF, and matching multipart boundaries', () => {
  const unicodeSubject = 'AAU-Forum login code 🌍';
  const mime = buildMimeMessage(message({ subject: unicodeSubject, text: 'Plain text\nwith UTF-8: 🌍', html: '<p>Hello 🌍</p>' }), 'test-boundary_1');
  const [headerBlock, ...bodyBlocks] = mime.split('\r\n\r\n');

  assert.ok(headerBlock.includes(`Subject: ${encodeMimeHeaderValue(unicodeSubject)}`));
  assert.equal(headerBlock.includes(unicodeSubject), false);
  assert.ok(headerBlock.includes('Content-Type: multipart/alternative; boundary="test-boundary_1"'));
  const withoutCrlf = mime.replace(/\r\n/g, '');
  assert.equal(withoutCrlf.includes('\n'), false); // All generated line breaks use CRLF.
  assert.equal(withoutCrlf.includes('\r'), false); // No bare carriage returns.
  assert.ok(mime.includes('\r\n--test-boundary_1\r\n'));
  assert.ok(mime.includes('\r\n--test-boundary_1--\r\n') || mime.endsWith('\r\n--test-boundary_1--'));
  assert.ok(bodyBlocks.length > 0);

  const encodedWords = [...encodeMimeHeaderValue(unicodeSubject).matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)];
  assert.ok(encodedWords.length > 0);
  const decodedSubject = Buffer.concat(encodedWords.map(word => Buffer.from(word[1], 'base64'))).toString('utf8');
  assert.equal(decodedSubject, unicodeSubject);
});

test('MIME construction supports text-only messages and preserves text + HTML as alternatives when HTML is supplied', () => {
  const plain = buildMimeMessage(message({ subject: 'Plain', text: 'Hello\r\nworld' }), 'plain-boundary');
  assert.ok(plain.includes('Content-Type: text/plain; charset="UTF-8"'));
  assert.equal(plain.includes('multipart/alternative'), false);
  assert.equal(mimePlainBody(plain), 'Hello\r\nworld');

  const alternative = buildMimeMessage(message({ text: 'Plain', html: '<p>HTML</p>' }), 'html-boundary');
  assert.ok(alternative.includes('multipart/alternative; boundary="html-boundary"'));
});

test('RFC 2047 subject chunks preserve valid UTF-8, folding, printable ASCII safety, and long Unicode content', () => {
  const value = `Hello 🌍 ${'é'.repeat(80)} ${'a'.repeat(100)}`;
  const encoded = encodeMimeHeaderValue(value);
  const words = [...encoded.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)];
  assert.ok(words.length > 1);
  assert.ok(encoded.includes('\r\n '));
  assert.equal(encoded.includes(value), false);
  const decoded = Buffer.concat(words.map(word => Buffer.from(word[1], 'base64'))).toString('utf8');
  assert.equal(decoded, value);
  assert.equal(encoded.includes('\r\nBcc:'), false);
});

test('base64url encoding is URL-safe, unpadded, and UTF-8 safe', () => {
  const encoded = encodeBase64Url('Hello 🌍\r\nBcc: nope@example.com');
  assert.equal(/^[A-Za-z0-9_-]+$/.test(encoded), true);
  assert.equal(encoded.includes('='), false);
  assert.equal(Buffer.from(encoded, 'base64url').toString('utf8'), 'Hello 🌍\r\nBcc: nope@example.com');
});

test('CRLF, CR, LF, NUL, malformed, injected, invalid, and non-string headers are rejected before any provider request', async t => {
  const output = silenceConsole(t);
  let tokenRequests = 0;
  let fetchRequests = 0;
  const transport = createGmailApiTransport({
    oauth2Client: oauth2Client({ async getAccessToken() { tokenRequests++; return { token: 'x' }; } }),
    async fetchImpl() { fetchRequests++; return { ok: true }; }
  });

  const invalidMessages = [
    null,
    [],
    {},
    message({ to: 'not-an-email' }),
    message({ to: 'student@example.com\r\nBcc:victim@example.com' }),
    message({ from: `${FROM}\nBcc:victim@example.com` }),
    message({ from: `${FROM}\r\nSubject: injected` }),
    message({ from: '' }),
    message({ from: 'not-an-email' }),
    message({ from: null }),
    message({ to: 'student@example.com\rBcc:victim@example.com' }),
    message({ to: 'student@example.com\nBcc:victim@example.com' }),
    message({ to: 'student@example.com Bcc:victim@example.com' }),
    message({ subject: '' }),
    message({ subject: '   ' }),
    message({ subject: null }),
    message({ subject: 123 }),
    message({ subject: 'Hello\r\nBcc:victim@example.com' }),
    message({ subject: 'Hello\rBcc:victim@example.com' }),
    message({ subject: 'Hello\nBcc:victim@example.com' }),
    message({ subject: 'Hello\u0000Bcc:victim@example.com' }),
    message({ text: '' }),
    message({ text: '   ' }),
    message({ text: null }),
    message({ text: 123 }),
    message({ html: '' }),
    message({ html: '   ' }),
    message({ html: null }),
    message({ html: 123 }),
    message({ replyTo: 'support@example.com\r\nBcc:victim@example.com' }),
    message({ replyTo: 'not-an-email' }),
    message({ replyTo: '' })
  ];

  for (const invalid of invalidMessages) {
    await assert.rejects(transport.send(invalid), error => assertTransportError(error, INVALID_MESSAGE, ['victim@example.com', PROVIDER_SECRET]));
  }
  assert.equal(tokenRequests, 0);
  assert.equal(fetchRequests, 0);
  assert.deepEqual(output, []);
});

test('malformed construction configuration is rejected safely without constructing providers or printing secrets', t => {
  const output = silenceConsole(t);
  const invalidOptions = [
    undefined,
    null,
    false,
    true,
    0,
    'x',
    [],
    {},
    { oauth2Client: null },
    { oauth2Client: {} },
    { oauth2Client: { getAccessToken: true } },
    { clientId: '', clientSecret: 'x', refreshToken: 'x' },
    { clientId: 'x', clientSecret: '', refreshToken: 'x' },
    { clientId: 'x', clientSecret: 'x', refreshToken: '' },
    { clientId: 'x\ny', clientSecret: 'x', refreshToken: 'x' },
    { clientId: 'x', clientSecret: `x${PROVIDER_SECRET}\n`, refreshToken: 'x' },
    { clientId: 'x', clientSecret: 'x', refreshToken: 'x', fetchImpl: null },
    { clientId: 'x', clientSecret: 'x', refreshToken: 'x', fetchImpl: 'x' },
    { clientId: 'x', clientSecret: 'x', refreshToken: 'x', OAuth2ClientCtor: null }
  ];

  for (const options of invalidOptions) {
    assert.throws(() => createGmailApiTransport(options), error => assertTransportError(error, INVALID_CONFIGURATION, [PROVIDER_SECRET]));
  }
  assert.deepEqual(output, []);
});

test('OAuth2Client construction uses injected client ID + secret + refresh-token configuration only; no request is made at construction', t => {
  const output = silenceConsole(t);
  const constructed = [];
  let tokenRequests = 0;
  class FakeOAuth2Client {
    constructor(clientId, clientSecret) { constructed.push({ clientId, clientSecret }); }
    setCredentials(credentials) { this.credentials = credentials; constructed.push({ credentials }); }
    async getAccessToken() { tokenRequests++; return { token: 'x' }; }
  }

  createGmailApiTransport({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    refreshToken: 'test-refresh-token',
    OAuth2ClientCtor: FakeOAuth2Client,
    fetchImpl: async () => ({ ok: true })
  });

  assert.deepEqual(constructed, [
    { clientId: 'test-client-id', clientSecret: 'test-client-secret' },
    { credentials: { refresh_token: 'test-refresh-token' } }
  ]);
  assert.equal(tokenRequests, 0);
  assert.deepEqual(output, []);
});

test('OAuth2Client constructor failures become safe invalid configuration without causes or output', t => {
  const output = silenceConsole(t);
  class FailingOAuth2Client {
    constructor() { throw new Error(PROVIDER_SECRET); }
  }

  assert.throws(() => createGmailApiTransport({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    refreshToken: 'test-refresh-token',
    OAuth2ClientCtor: FailingOAuth2Client,
    fetchImpl: async () => ({ ok: true })
  }), error => assertTransportError(error, INVALID_CONFIGURATION, [PROVIDER_SECRET]));
  assert.deepEqual(output, []);
});

test('access-token acquisition failures, empty tokens, and rejected access tokens are safe API failures', async t => {
  const output = silenceConsole(t);
  const scenarios = [
    { getAccessToken: async () => { throw new Error(PROVIDER_SECRET); } },
    { getAccessToken: async () => ({ token: '' }) },
    { getAccessToken: async () => ({ token: null }) },
    { getAccessToken: async () => ({}) },
    { getAccessToken: async () => null },
    { getAccessToken: async () => ({ token: 123 }) },
    { getAccessToken: async () => { throw PROVIDER_SECRET; } }
  ];

  for (const scenario of scenarios) {
    const transport = createGmailApiTransport({ oauth2Client: oauth2Client(scenario), fetchImpl: async () => ({ ok: true }) });
    await assert.rejects(transport.send(message()), error => assertTransportError(error, API_REQUEST_FAILED, [PROVIDER_SECRET]));
  }
  assert.deepEqual(output, []);
});

test('Gmail HTTP rejection, API error responses, malformed responses, and network/provider failures never leak diagnostics', async t => {
  const output = silenceConsole(t);
  const failureFetchers = [
    async () => { throw new Error(PROVIDER_SECRET); },
    async () => { throw PROVIDER_SECRET; },
    async () => ({ ok: false, status: 403, statusText: PROVIDER_SECRET, body: PROVIDER_SECRET, error: { message: PROVIDER_SECRET } }),
    async () => ({ ok: false, status: 500, body: PROVIDER_SECRET }),
    async () => ({ ok: true, body: { error: PROVIDER_SECRET } }), // ok true is accepted; provider body need not contain error.
    async () => null,
    async () => ({}),
    async () => ({ ok: 1 }),
    async () => { return { ok: false }; }
  ];

  // The ok:true scenario above is a control, not a failure. Replace it with a failed status shape.
  failureFetchers[4] = async () => ({ ok: false, error: { message: PROVIDER_SECRET } });

  for (const fetchImpl of failureFetchers) {
    const transport = createGmailApiTransport({ oauth2Client: oauth2Client(), fetchImpl });
    await assert.rejects(transport.send(message({ text: 'private OTP 123456 body' })), error => assertTransportError(error, API_REQUEST_FAILED, [PROVIDER_SECRET, '123456', 'private OTP', 'body']));
  }
  assert.deepEqual(output, []);
});

test('successful provider response extras are ignored and no provider payload, token, OTP, or message content is returned', async t => {
  const output = silenceConsole(t);
  const transport = createGmailApiTransport({
    oauth2Client: oauth2Client({ async getAccessToken() { return { token: 'access-secret-test' }; } }),
    async fetchImpl() { return { ok: true, id: PROVIDER_SECRET, response: PROVIDER_SECRET, body: PROVIDER_SECRET }; }
  });

  const result = await transport.send(message({ text: 'Your code is 123456', subject: 'private subject' }));
  assert.equal(result, undefined);
  assert.deepEqual(output, []);
});

test('Gmail transport safe failures are transport-compatible and contain no cause or sensitive original error', async () => {
  const transport = createGmailApiTransport({
    oauth2Client: oauth2Client({ async getAccessToken() { throw new Error(`${PROVIDER_SECRET}\nstack-secret`); } }),
    fetchImpl: async () => ({ ok: true })
  });

  await assert.rejects(transport.send(message({ text: '123456 private content' })), error => {
    assertTransportError(error, API_REQUEST_FAILED, [PROVIDER_SECRET, 'stack-secret', '123456 private content', 'access-secret-test']);
    assert.notEqual(error.message, PROVIDER_SECRET);
    return true;
  });
});
