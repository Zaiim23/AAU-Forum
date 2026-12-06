'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { startTestHttpServer } = require('../helpers/httpServer');

test('starts an isolated HTTP server on an available localhost port', async () => {
  const app = express();
  const testServer = await startTestHttpServer(app);

  try {
    assert.ok(testServer.server.listening);
    assert.ok(testServer.url.startsWith('http://127.0.0.1:'));
    assert.ok(testServer.baseUrl.startsWith('http://127.0.0.1:'));
    assert.equal(testServer.url, testServer.baseUrl);

    const address = testServer.server.address();
    assert.equal(address.address, '127.0.0.1');
    assert.ok(Number.isInteger(address.port));
    assert.ok(address.port > 0);
    assert.equal(testServer.url, `http://127.0.0.1:${address.port}`);
  } finally {
    await testServer.close();
  }
});

test('supports real HTTP request/response behavior using built-in fetch', async () => {
  const app = express();
  app.use((req, res, next) => {
    res.setHeader('X-Test-Middleware', 'applied');
    next();
  });
  app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, path: req.path });
  });
  app.get('/query', (req, res) => {
    res.json({ value: req.query.value });
  });

  const testServer = await startTestHttpServer(app);

  try {
    const health = await fetch(`${testServer.url}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('content-type')?.includes('application/json'), true);
    assert.equal(health.headers.get('x-test-middleware'), 'applied');
    assert.deepEqual(await health.json(), { ok: true, path: '/health' });

    const query = await fetch(`${testServer.url}/query?value=test-value`);
    assert.equal(query.status, 200);
    assert.deepEqual(await query.json(), { value: 'test-value' });
  } finally {
    await testServer.close();
  }
});

test('supports actual HTTP POST requests with JSON bodies', async () => {
  const app = express();
  app.use(express.json());
  app.post('/echo', (req, res) => {
    res.status(201).json({ received: req.body });
  });

  const testServer = await startTestHttpServer(app);

  try {
    const response = await fetch(`${testServer.url}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello', count: 2 })
    });

    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { received: { message: 'hello', count: 2 } });
  } finally {
    await testServer.close();
  }
});

test('cleanup reliably closes the server', async () => {
  const app = express();
  app.get('/', (req, res) => res.send('ok'));
  const testServer = await startTestHttpServer(app);

  try {
    const response = await fetch(testServer.url);
    assert.equal(await response.text(), 'ok');
  } finally {
    await testServer.close();
  }

  assert.equal(testServer.server.listening, false);
  assert.equal(testServer.server.address(), null);
  await assert.rejects(async () => {
    await fetch(testServer.url);
  });
});

test('cleanup is idempotent', async () => {
  const app = express();
  const testServer = await startTestHttpServer(app);

  await testServer.close();
  await testServer.close();

  assert.equal(testServer.server.listening, false);
  assert.equal(testServer.server.address(), null);
});

test('cleanup runs when a test fails', async () => {
  const app = express();
  app.get('/', (req, res) => res.send('ok'));
  const testServer = await startTestHttpServer(app);

  try {
    try {
      assert.equal(await (await fetch(testServer.url)).text(), 'ok');
      assert.fail('intentional test failure');
    } finally {
      await testServer.close();
    }
  } catch (error) {
    assert.equal(error.message, 'intentional test failure');
  }

  assert.equal(testServer.server.listening, false);
});

test('shutdown errors are propagated and cleanup can be retried', async () => {
  const app = express();
  const testServer = await startTestHttpServer(app);
  const originalClose = testServer.server.close;
  let closeCalls = 0;

  testServer.server.close = callback => {
    closeCalls += 1;
    if (closeCalls === 1) {
      callback(new Error('intentional shutdown failure'));
      return testServer.server;
    }
    return originalClose.call(testServer.server, callback);
  };

  await assert.rejects(() => testServer.close(), /intentional shutdown failure/);
  testServer.server.close = originalClose;
  await testServer.close();

  assert.equal(testServer.server.listening, false);
});
