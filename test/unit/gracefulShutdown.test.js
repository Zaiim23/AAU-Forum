'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createGracefulShutdown, registerGracefulShutdown } = require('../../services/gracefulShutdown');

test('shutdown closes Socket.IO + HTTP, drains session operations, disconnects shared Mongo once; concurrent + repeated calls share one run', async () => {
  const calls = [];
  let sessionStoreCloseCalls = 0;
  let disconnectCalls = 0;
  const sessionStore = { close() { sessionStoreCloseCalls += 1; } };
  void sessionStore; // The shutdown API has no session-store close path.

  const shutdown = createGracefulShutdown({
    closeSocketIoAndHttpServer: async () => { calls.push('close-socket-io-and-http'); },
    waitForSessionOperations: async () => { calls.push('drain-session-operations'); },
    disconnectDatabase: async () => { disconnectCalls += 1; calls.push('disconnect-shared-mongoose-client'); },
    timeoutMs: 1000
  });

  const first = shutdown();
  const concurrent = shutdown();
  assert.strictEqual(first, concurrent);
  await Promise.all([first, concurrent]);
  await shutdown();

  assert.deepEqual(calls, ['close-socket-io-and-http', 'drain-session-operations', 'disconnect-shared-mongoose-client']);
  assert.equal(disconnectCalls, 1);
  assert.equal(sessionStoreCloseCalls, 0);
});

test('close or drain failure still disconnects shared Mongo exactly once and returns failure', async () => {
  let disconnectCalls = 0;
  const shutdown = createGracefulShutdown({
    closeSocketIoAndHttpServer: async () => { throw new Error('close failed'); },
    waitForSessionOperations: async () => { throw new Error('not reached in this test'); },
    disconnectDatabase: async () => { disconnectCalls += 1; },
    timeoutMs: 1000
  });

  await assert.rejects(shutdown(), /close failed/);
  await assert.rejects(shutdown(), /close failed/); // repeated signals receive same safe shutdown outcome
  assert.equal(disconnectCalls, 1);
});

test('drain failure still disconnects shared Mongo and propagates', async () => {
  let disconnectCalls = 0;
  const shutdown = createGracefulShutdown({
    closeSocketIoAndHttpServer: async () => {},
    waitForSessionOperations: async () => { throw new Error('drain failed'); },
    disconnectDatabase: async () => { disconnectCalls += 1; },
    timeoutMs: 1000
  });
  await assert.rejects(shutdown(), /drain failed/);
  assert.equal(disconnectCalls, 1);
});

test('hanging close is bounded, forced, and still releases shared Mongo; repeated calls do not restart', async () => {
  let forceCloseCalls = 0;
  let disconnectCalls = 0;
  const shutdown = createGracefulShutdown({
    closeSocketIoAndHttpServer: () => new Promise(() => {}),
    waitForSessionOperations: async () => { throw new Error('not reached'); },
    disconnectDatabase: async () => { disconnectCalls += 1; },
    timeoutMs: 5,
    forceClose() { forceCloseCalls += 1; }
  });

  await assert.rejects(shutdown(), /timed out/);
  assert.equal(forceCloseCalls, 1);
  assert.equal(disconnectCalls, 1);
  await assert.rejects(shutdown(), /timed out/);
  assert.equal(disconnectCalls, 1);
});

test('SIGINT + SIGTERM + repeated signals call one idempotent shutdown; handler registration is explicit', async () => {
  const listeners = {};
  const target = { exitCode: 0, on(name, listener) { listeners[name] = listener; } };
  let disconnectCalls = 0;
  let closeCalls = 0;
  const shutdown = createGracefulShutdown({
    closeSocketIoAndHttpServer: async () => { closeCalls += 1; },
    disconnectDatabase: async () => { disconnectCalls += 1; },
    timeoutMs: 1000
  });

  registerGracefulShutdown(shutdown, target, error => { throw error; });
  assert.equal(typeof listeners.SIGINT, 'function');
  assert.equal(typeof listeners.SIGTERM, 'function');

  await Promise.all([listeners.SIGINT(), listeners.SIGTERM(), listeners.SIGINT()]);
  assert.equal(closeCalls, 1);
  assert.equal(disconnectCalls, 1);

  const serverSource = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(serverSource.includes('if (require.main === module) {\n  registerGracefulShutdown(shutdown);'));
  assert.equal(serverSource.includes('sessionStore.close'), false);
  assert.equal(serverSource.includes('activeSessionStore.close'), false);
  assert.ok(serverSource.includes('disconnectDatabase: () => mongoose.disconnect()'));
});
