'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const { startTestHttpServer } = require('../helpers/httpServer');
const { secureImageUpload, MAX_FILE_SIZE, removeUploadedFile } = require('../../services/secureImageUpload');

const repositoryRoot = path.resolve(__dirname, '../..');
const validPng = fs.readFileSync(path.join(repositoryRoot, 'public/images/default.png'));

async function temporaryDirectory() { return fsp.mkdtemp(path.join(os.tmpdir(), 'aau-forum-phase36-')); }

function rejectedUploadApp(directory) {
  const app = express();
  app.post('/upload', secureImageUpload('picture', { uploadsDirectory: directory }), (req, res) => res.sendStatus(200));
  app.use((error, req, res, next) => { void error; void next; res.status(400).send('Only image files are allowed'); });
  return app;
}

async function postForm(server, form) {
  return fetch(server.url + '/upload', { method: 'POST', body: form });
}

test('multipart strict field/file/part limits reject excessive fields, files, unexpected file input, field names/sizes safely + cleanup; valid event picture remains; 5 MiB fileSize unchanged', async () => {
  assert.equal(MAX_FILE_SIZE, 5 * 1024 * 1024);
  const directory = await temporaryDirectory();
  let server;
  try {
    server = await startTestHttpServer(rejectedUploadApp(directory));
    async function rejected(form, label) {
      const response = await postForm(server, form);
      assert.equal(response.status, 400, label);
      assert.ok(!((await response.text()).includes('secret')));
      assert.deepEqual(fs.readdirSync(directory), [], label);
    }

    // Valid baseline + normal fields.
    const valid = new FormData();
    valid.append('_csrf', 'a'.repeat(64));
    valid.append('title', 'Valid event');
    valid.append('description', 'Valid description');
    valid.append('dateFor', '2026-01-01T00:00');
    valid.append('location', 'Room 1');
    valid.append('tags', 'study');
    valid.append('picture', new Blob([validPng], { type: 'image/png' }), 'picture.png');
    let response = await postForm(server, valid);
    assert.equal(response.status, 200);
    const stored = fs.readdirSync(directory);
    assert.equal(stored.length, 1);
    for (const name of stored) await fsp.rm(path.join(directory, name));

    // Excessive ordinary fields.
    const tooManyFields = new FormData();
    for (let i = 0; i < 40; i += 1) tooManyFields.append(`field-${i}`, 'x');
    tooManyFields.append('picture', new Blob([validPng], { type: 'image/png' }), 'picture.png');
    await rejected(tooManyFields, 'excessive fields');

    // Field value too large.
    const largeField = new FormData();
    largeField.append('description', 'x'.repeat(33 * 1024));
    largeField.append('picture', new Blob([validPng], { type: 'image/png' }), 'picture.png');
    await rejected(largeField, 'field size');

    // Field name too large.
    const longName = new FormData();
    longName.append('x'.repeat(129), 'value');
    longName.append('picture', new Blob([validPng], { type: 'image/png' }), 'picture.png');
    await rejected(longName, 'field name size');

    // Too many files + unexpected file field + duplicate expected file.
    const tooManyFiles = new FormData();
    tooManyFiles.append('picture', new Blob([validPng], { type: 'image/png' }), 'one.png');
    tooManyFiles.append('extra', new Blob([validPng], { type: 'image/png' }), 'two.png');
    await rejected(tooManyFiles, 'unexpected + extra file');

    const duplicateExpected = new FormData();
    duplicateExpected.append('picture', new Blob([validPng], { type: 'image/png' }), 'one.png');
    duplicateExpected.append('picture', new Blob([validPng], { type: 'image/png' }), 'two.png');
    await rejected(duplicateExpected, 'multiple files on picture');

    const onlyUnexpected = new FormData();
    onlyUnexpected.append('other-file', new Blob([validPng], { type: 'image/png' }), 'other.png');
    await rejected(onlyUnexpected, 'unexpected file field');

    // File size rejection uses same strict 5 MiB limit and no output.
    const oversized = new FormData();
    oversized.append('picture', new Blob([Buffer.alloc(MAX_FILE_SIZE + 1, 1)], { type: 'image/png' }), 'big.png');
    await rejected(oversized, 'oversized file');

    // Malformed image is rejected after Multer; no partial output.
    const malformed = new FormData();
    malformed.append('picture', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'bad.png');
    await rejected(malformed, 'malformed image');
  } finally {
    await server?.close();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('rejected output cleanup removes only generated validated file after downstream rejection', async () => {
  const directory = await temporaryDirectory();
  let server;
  try {
    const app = express();
    app.post('/upload', secureImageUpload('picture', { uploadsDirectory: directory }), async (req, res, next) => {
      try {
        if (req.file) await removeUploadedFile(req); // controller-style downstream rejection cleanup
        res.status(400).send('rejected');
      } catch (error) { next(error); }
    });
    server = await startTestHttpServer(app);
    const form = new FormData();
    form.append('picture', new Blob([validPng], { type: 'image/png' }), 'picture.png');
    assert.equal((await postForm(server, form)).status, 400);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    await server?.close();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('aborted multipart upload leaves no partial or validated output', async () => {
  const directory = await temporaryDirectory();
  let server;
  try {
    const app = express();
    app.post('/upload', secureImageUpload('picture', { uploadsDirectory: directory }), (req, res) => res.sendStatus(200));
    app.use((error, req, res, next) => { void error; void next; if (!res.headersSent) res.status(400).end(); });
    server = await startTestHttpServer(app);
    const target = new URL(server.url + '/upload');
    const boundary = 'aau-forum-aborted-upload-boundary';
    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="picture"; filename="partial.png"\r\nContent-Type: image/png\r\n\r\n`
    );

    await new Promise(resolve => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(); } };
      const request = http.request({
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': preamble.length + validPng.length }
      });
      request.on('error', finish); // client-side abort is expected
      request.on('close', finish);
      request.end(preamble); // send an incomplete multipart preamble + incomplete image
      request.destroy(); // abort before Content-Length bytes / terminal multipart boundary arrive
    });

    // Allow Multer's aborted-request callback to run; no output is ever created before complete validation.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fs.readdirSync(directory), []); // no partial output; rejected client response is not required after abort
  } finally {
    await server?.close();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('appFactory classifies body-parser rejection precisely without misclassifying downstream errors', async t => {
  const consoleError = t.mock.method(console, 'error', () => {});
  const { createApp } = require('../../appFactory');
  const csrf = 'a'.repeat(64);
  const app = createApp({
    sessionMiddleware(req, res, next) {
      req.session = { csrfToken: csrf, save(callback) { callback(null); }, regenerate(callback) { callback(null); }, destroy(callback) { callback(null); } };
      next();
    }
  });
  // createApp() installs its error handler; temporarily move it after test routes.
  const appFactoryErrorHandler = app.router.stack.pop();
  app.post('/__json', (req, res) => res.sendStatus(200));
  app.post('/__urlencoded', (req, res) => res.sendStatus(200));
  app.post('/__unrelated-413', (req, res, next) => {
    const error = new Error('secret internal details');
    error.status = 413;
    next(error);
  });
  app.post('/__unrelated-500', (req, res, next) => next(new Error('secret internal details')));
  app.router.stack.push(appFactoryErrorHandler);

  const server = await startTestHttpServer(app);
  const headers = { 'X-CSRF-Token': csrf };
  async function rejectedResponse(response, status, message, label) {
    assert.equal(response.status, status, label);
    const body = await response.text();
    assert.ok(body.includes(message), `${label}: safe response`);
    assert.equal(body.includes('secret'), false, `${label}: no internals`);
    assert.equal(body.includes('Something went wrong. Please try again.') && status !== 500, false, `${label}: no generic 500`);
  }

  try {
    // Malformed JSON remains safe 400.
    let response = await fetch(server.url + '/__json', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{bad json secret'
    });
    await rejectedResponse(response, 400, 'Malformed or aborted request.', 'entity.parse.failed');

    // Depth rejection from body-parser's querystring parser is safe 400, not generic 500.
    response = await fetch(server.url + '/__urlencoded', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `_csrf=${csrf}&a[a][a][a][a][a]=secret`
    });
    await rejectedResponse(response, 400, 'Malformed or aborted request.', 'querystring.parse.rangeError');

    // Actual oversized ordinary bodies remain 413.
    response = await fetch(server.url + '/__json', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ _csrf: csrf, value: 'x'.repeat(101 * 1024) })
    });
    await rejectedResponse(response, 413, 'Request body is too large.', 'entity.too.large');

    // Excessive URL-encoded parameters remain 413.
    const fields = new URLSearchParams({ _csrf: csrf });
    for (let i = 0; i < 110; i += 1) fields.append(`field-${i}`, 'x');
    response = await fetch(server.url + '/__urlencoded', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: fields.toString()
    });
    await rejectedResponse(response, 413, 'Request body is too large.', 'parameters.too.many');

    // An unrelated downstream error carrying status=413 must not become body-size rejection.
    response = await fetch(server.url + '/__unrelated-413', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ _csrf: csrf })
    });
    await rejectedResponse(response, 500, 'Something went wrong. Please try again.', 'unrelated status 413');
    assert.ok(consoleError.mock.calls.some(call => call.arguments[0]?.message === 'secret internal details'));

    // Unknown errors retain generic safe 500 handling.
    response = await fetch(server.url + '/__unrelated-500', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ _csrf: csrf })
    });
    await rejectedResponse(response, 500, 'Something went wrong. Please try again.', 'unrelated status 500');
  } finally { await server.close(); }
});

test('Content-Length/body-size mismatch returns safe 400 without internal details', async t => {
  const consoleError = t.mock.method(console, 'error', () => {});
  void consoleError;
  const { createApp } = require('../../appFactory');
  const csrf = 'a'.repeat(64);
  const app = createApp({
    sessionMiddleware(req, res, next) {
      req.session = { csrfToken: csrf, save(callback) { callback(null); }, regenerate(callback) { callback(null); }, destroy(callback) { callback(null); } };
      next();
    }
  });
  app.post('/__urlencoded', (req, res) => res.sendStatus(200));
  const server = await startTestHttpServer(app);
  const target = new URL(server.url);
  const body = `_csrf=${csrf}&value=x`;

  try {
    const rawResponse = await new Promise((resolve, reject) => {
      let response = '';
      const socket = net.connect(Number(target.port), target.hostname, () => {
        socket.write([
          'POST /__urlencoded HTTP/1.1',
          `Host: ${target.host}`,
          `X-CSRF-Token: ${csrf}`,
          'Content-Type: application/x-www-form-urlencoded',
          `Content-Length: ${Buffer.byteLength(body) + 1}`, // claim one byte more than is sent
          'Connection: close',
          '',
          ''
        ].join('\r\n') + body);
        socket.end(); // invalid Content-Length + early FIN
      });
      socket.setEncoding('utf8');
      socket.on('data', chunk => { response += chunk; });
      socket.on('end', () => resolve(response));
      socket.on('error', reject);
      socket.setTimeout(5000, () => socket.destroy(new Error('Timed out waiting for rejected response.')));
    });

    assert.match(rawResponse, /^HTTP\/1\.1 400\b/);
    assert.equal(rawResponse.includes('secret'), false);
    assert.equal(rawResponse.includes('Something went wrong. Please try again.'), false);
    const renderedBody = rawResponse.split('\r\n\r\n').slice(1).join('\r\n\r\n');
    assert.ok(renderedBody.length === 0 || renderedBody.includes('Malformed or aborted request.'));
  } finally { await server.close(); }
});

test('appFactory JSON + URL-encoded body size + parameter limits reject safely; no files/profile policy weakened', async () => {
  const { createApp } = require('../../appFactory');
  const csrf = 'a'.repeat(64);
  const app = createApp({
    sessionMiddleware(req, res, next) {
      req.session = { csrfToken: csrf, save(callback) { callback(null); }, regenerate(callback) { callback(null); }, destroy(callback) { callback(null); } };
      next();
    }
  });
  app.post('/__json', (req, res) => res.sendStatus(200));
  app.post('/__urlencoded', (req, res) => res.sendStatus(200));
  const server = await startTestHttpServer(app);
  const headers = { 'X-CSRF-Token': csrf };
  try {
    let response = await fetch(server.url + '/__json', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ _csrf: csrf, value: 'x'.repeat(101 * 1024) })
    });
    assert.equal(response.status, 413); await response.arrayBuffer();

    response = await fetch(server.url + '/__json', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{bad json' });
    assert.equal(response.status, 400); await response.arrayBuffer();

    response = await fetch(server.url + '/__urlencoded', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `_csrf=${csrf}&value=${'x'.repeat(101 * 1024)}`
    });
    assert.equal(response.status, 413); await response.arrayBuffer();

    const fields = new URLSearchParams({ _csrf: csrf });
    for (let i = 0; i < 110; i += 1) fields.append(`field-${i}`, 'x');
    response = await fetch(server.url + '/__urlencoded', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: fields.toString()
    });
    assert.equal(response.status, 413); await response.arrayBuffer();

    // No profile or CSRF weakening; valid small request still works.
    response = await fetch(server.url + '/__urlencoded', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `_csrf=${csrf}&value=ok` });
    assert.equal(response.status, 200); await response.arrayBuffer();
  } finally { await server.close(); }
});
