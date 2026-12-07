'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const ejs = require('ejs');

const { startTestHttpServer } = require('../helpers/httpServer');
const {
  httpSecurity,
  generateCspNonce,
  requestIsSecure,
  websocketOrigin,
  HSTS_VALUE,
  PERMISSIONS_POLICY
} = require('../../middleware/httpSecurity');

const repositoryRoot = path.resolve(__dirname, '../..');

function parseCsp(policy) {
  const directives = {};
  for (const entry of policy.split(';')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(' ');
    if (separator === -1) directives[trimmed] = '';
    else directives[trimmed.slice(0, separator)] = trimmed.slice(separator + 1).trim();
  }
  return directives;
}

function securityHeaders(req = { headers: { host: 'example.com' }, secure: false }) {
  const headers = {};
  const res = { locals: {}, setHeader(name, value) { headers[name.toLowerCase()] = value; } };
  let nextCalled = false;
  httpSecurity(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  return { headers, locals: res.locals };
}

async function withSecurityApp(callback) {
  const app = express();
  app.use(httpSecurity);
  app.get('/headers', (req, res) => {
    res.json({
      nonce: res.locals.cspNonce,
      policy: res.getHeader('Content-Security-Policy')
    });
  });
  app.get('/public', (req, res) => res.send('public'));
  app.get('/failure', () => { throw new Error('test failure'); });
  app.use((error, req, res, next) => { void error; void next; res.status(500).send('Something went wrong.'); });

  const testServer = await startTestHttpServer(app);
  try { await callback(testServer.url); }
  finally { await testServer.close(); }
}

test('every response receives nosniff, frame denial, restrictive referrer/permissions, and enforced CSP', async () => {
  await withSecurityApp(async url => {
    for (const route of ['/headers', '/public', '/missing', '/failure']) {
      const response = await fetch(`${url}${route}`);
      const headers = response.headers;
      assert.equal(headers.get('x-content-type-options'), 'nosniff', route);
      assert.equal(headers.get('x-frame-options'), 'DENY', route);
      assert.equal(headers.get('referrer-policy'), 'no-referrer', route);
      assert.equal(headers.get('permissions-policy'), PERMISSIONS_POLICY, route);
      assert.ok(headers.get('content-security-policy'), route);
      assert.equal(headers.get('content-security-policy-report-only'), null, route);
      await response.arrayBuffer();
    }
  });
});

test('CSP contains restrictive required directives, same-origin resources, Socket.IO, and no unsafe allowances', async () => {
  await withSecurityApp(async url => {
    const response = await fetch(`${url}/headers`);
    const payload = await response.json();
    const policy = payload.policy;
    const directives = parseCsp(policy);

    const required = [
      'default-src', 'script-src', 'style-src', 'img-src', 'connect-src', 'font-src',
      'object-src', 'base-uri', 'form-action', 'frame-ancestors'
    ];
    for (const directive of required) assert.ok(Object.hasOwn(directives, directive), directive);

    assert.equal(directives['default-src'], "'self'");
    assert.ok(directives['script-src'].split(' ').includes("'self'"));
    assert.ok(directives['script-src'].split(' ').includes(`'nonce-${payload.nonce}'`));
    assert.equal(directives['style-src'], "'self'");
    assert.equal(directives['img-src'], "'self'");
    assert.ok(directives['connect-src'].split(' ').includes("'self'"));
    assert.ok(directives['connect-src'].split(' ').includes(new URL(url).origin.replace(/^http/, 'ws')));
    assert.equal(directives['font-src'], "'self'");
    assert.equal(directives['object-src'], "'none'");
    assert.equal(directives['base-uri'], "'none'");
    assert.equal(directives['form-action'], "'self'");
    assert.equal(directives['frame-ancestors'], "'none'");

    for (const unsafe of ['unsafe-inline', 'unsafe-eval', 'unsafe-hashes', 'unsafe-allow-redirects', '*']) {
      assert.equal(policy.includes(unsafe), false, unsafe);
    }
    assert.equal(policy.includes('report-only'), false);
  });
});

test('same-origin image, static, event-upload routes retain CSP/nosniff; form-action and connect-src remain same-origin', async () => {
  const app = express();
  app.use(httpSecurity);
  app.use(express.static(path.join(repositoryRoot, 'public')));
  app.get('/event-image', (req, res) => res.sendFile(path.join(repositoryRoot, 'public/images/default.png')));
  const testServer = await startTestHttpServer(app);
  try {
    const response = await fetch(`${testServer.url}/images/default.png`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const directives = parseCsp(response.headers.get('content-security-policy') || '');
    assert.equal(directives['img-src'], "'self'");
    assert.equal(directives['form-action'], "'self'");
    await response.arrayBuffer();
  } finally { await testServer.close(); }
});

test('CSP nonces are cryptographically generated, base64, unique, and unique per response', async () => {
  const first = generateCspNonce();
  const second = generateCspNonce();
  assert.notEqual(first, second);
  assert.match(first, /^[A-Za-z0-9+/]{22}==$/); // 16 random bytes, base64-encoded
  assert.match(second, /^[A-Za-z0-9+/]{22}==$/);

  await withSecurityApp(async url => {
    const firstResponse = await fetch(`${url}/headers`);
    const secondResponse = await fetch(`${url}/headers`);
    const firstPayload = await firstResponse.json();
    const secondPayload = await secondResponse.json();
    assert.notEqual(firstPayload.nonce, secondPayload.nonce);
    assert.notEqual(firstPayload.policy, secondPayload.policy);
    assert.ok(firstPayload.policy.includes(`'nonce-${firstPayload.nonce}'`));
    assert.ok(secondPayload.policy.includes(`'nonce-${secondPayload.nonce}'`));
    assert.equal(firstPayload.policy.includes(`'nonce-${secondPayload.nonce}'`), false);
  });
});

test('secure request detection supports HTTPS and Render-style forwarded protocol without trusting malformed input', () => {
  assert.equal(requestIsSecure({ secure: true, headers: {} }), true);
  assert.equal(requestIsSecure({ secure: false, headers: { 'x-forwarded-proto': 'https' } }), true);
  assert.equal(requestIsSecure({ secure: false, headers: { 'x-forwarded-proto': 'HTTPS,http' } }), true);
  assert.equal(requestIsSecure({ secure: false, headers: { 'x-forwarded-proto': 'http' } }), false);
  assert.equal(requestIsSecure({ secure: false, headers: { 'x-forwarded-proto': 'httpsx' } }), false);
  assert.equal(requestIsSecure({ secure: false, headers: {} }), false);
});

test('same-origin WebSocket source matches scheme/host/port and rejects unsafe or injected Host values', () => {
  assert.equal(websocketOrigin({ secure: false, headers: { host: 'example.com' } }), 'ws://example.com');
  assert.equal(websocketOrigin({ secure: true, headers: { host: 'example.com' } }), 'wss://example.com');
  assert.equal(websocketOrigin({ secure: false, headers: { host: 'example.com:3000', 'x-forwarded-proto': 'https' } }), 'wss://example.com:3000');
  assert.equal(websocketOrigin({ secure: false, headers: { host: 'example.com', 'x-forwarded-proto': 'https' } }), 'wss://example.com');

  for (const host of [
    '', 'example.com\nevil', 'example.com\revil', 'example.com evil', 'example.com,evil',
    'example.com;evil', 'example.com@evil', 'example.com/ evil', 'example.com\\evil',
    'example.com?x', 'example.com#x', 'example.com/path', 'example.com, evil', "example.com'",
    'example.com"', 'example.com\0'
  ]) assert.equal(websocketOrigin({ secure: false, headers: { host } }), null, JSON.stringify(host));
});

test('HSTS is production-only and emitted only for secure requests, including Render forwarded HTTPS', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'test';
    assert.equal(securityHeaders({ secure: true, headers: { host: 'example.com' } }).headers['strict-transport-security'], undefined);
    assert.equal(securityHeaders({ secure: true, headers: { host: 'example.com' } }).headers['strict-transport-security'], undefined);

    process.env.NODE_ENV = 'production';
    assert.equal(securityHeaders({ secure: false, headers: { host: 'example.com' } }).headers['strict-transport-security'], undefined);
    assert.equal(securityHeaders({ secure: false, headers: { host: 'example.com', 'x-forwarded-proto': 'http' } }).headers['strict-transport-security'], undefined);
    assert.equal(securityHeaders({ secure: true, headers: { host: 'example.com' } }).headers['strict-transport-security'], HSTS_VALUE);
    assert.equal(securityHeaders({ secure: false, headers: { host: 'example.com', 'x-forwarded-proto': 'https' } }).headers['strict-transport-security'], HSTS_VALUE);
    assert.equal(securityHeaders({ secure: false, headers: { host: 'example.com', 'x-forwarded-proto': 'https,http' } }).headers['strict-transport-security'], HSTS_VALUE);
    assert.ok(HSTS_VALUE.includes('max-age=31536000'));
    assert.ok(HSTS_VALUE.includes('includeSubDomains'));
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test('Polls has a nonced inline script, no inline styles/event handlers, and CSP-compatible progress rendering', async () => {
  const rendered = await ejs.renderFile(path.join(repositoryRoot, 'views/Polls.ejs'), {
    title: 'Polls',
    active: 'polls',
    currentUser: null,
    notifications: [],
    notificationCount: 0,
    csrfToken: 'c'.repeat(64),
    cspNonce: 'test-nonce',
    formatDate: () => '',
    safeLocalUrl: value => value,
    safeImageUrl: value => value,
    safeProfileHref: () => '#',
    activePolls: [{
      _id: 'poll-1',
      userId: { _id: 'user-1', username: 'User' },
      title: 'Poll',
      description: '',
      dateFor: new Date(0),
      answers: [{ _id: 'answer-1', answer: 'Yes', answered: [1] }],
      tags: []
    }],
    previousPolls: []
  });

  assert.ok(rendered.includes('nonce="test-nonce"'));
  assert.equal(rendered.includes('style='), false);
  assert.equal(/\son[a-zA-Z]+\s*=/.test(rendered), false);
  assert.ok(rendered.includes('data-progress-percent="100"'));
  assert.ok(rendered.includes('element.style.width'));
  assert.ok(rendered.includes('Math.min(100, Math.max(0, value))'));
  assert.ok(rendered.includes("document.querySelector('[data-previous-toggle]')"));
});

test('no template, public HTML/JavaScript/CSS source introduces inline styles, event handlers, or unsafe scripts', () => {
  const files = [];
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'uploads') continue;
        walk(full);
      } else if (/\.(?:ejs|html|js|css)$/i.test(entry.name)) files.push(full);
    }
  }
  walk(path.join(repositoryRoot, 'views'));
  walk(path.join(repositoryRoot, 'public'));

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(/\sstyle\s*=/.test(source), false, `${file}: inline style`);
    assert.equal(/\son[a-zA-Z]+\s*=/.test(source), false, `${file}: inline event handler`);
    assert.equal(/javascript\s*:/i.test(source), false, `${file}: javascript URL`);
    assert.equal(/<style\b/i.test(source), false, `${file}: style element`);
  }
});

test('app registers security middleware before public/uploads/routes and leaves profile-picture policy untouched', () => {
  const source = fs.readFileSync(path.join(repositoryRoot, 'appFactory.js'), 'utf8');
  const securityIndex = source.indexOf('app.use(httpSecurity);');
  assert.ok(securityIndex >= 0);
  assert.ok(securityIndex < source.indexOf('express.static'));
  assert.ok(securityIndex < source.indexOf("app.use('/uploads'"));
  assert.ok(securityIndex < source.indexOf("app.use('/', noteRoutes"));
  assert.equal(source.includes("imageUpload('profilePic')"), false);
});
