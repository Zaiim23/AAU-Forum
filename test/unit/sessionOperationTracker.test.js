'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { trackSessionOperations, TRACKED_METHODS } = require('../../services/sessionOperationTracker');

test('tracked session methods hold shutdown drain until callbacks finish, including failures', async () => {
  assert.deepEqual(TRACKED_METHODS, ['get', 'set', 'touch', 'destroy']);
  const pending = [];
  const store = {};
  for (const method of TRACKED_METHODS) store[method] = (...args) => pending.push({ method, args });

  const tracker = trackSessionOperations(store);
  assert.equal(tracker.pendingCount(), 0);

  store.get('id', () => {});
  store.set('id', {}, () => {});
  store.touch('id', {}, () => {});
  store.destroy('id', () => {});
  assert.equal(tracker.pendingCount(), 4);

  let idle = false;
  const drained = tracker.waitForIdle().then(() => { idle = true; });
  await Promise.resolve();
  assert.equal(idle, false);

  for (const { args } of pending.slice(0, 2)) args.at(-1)(null);
  assert.equal(tracker.pendingCount(), 2);
  assert.equal(idle, false);
  pending[2].args.at(-1)(new Error('touch failed')); // callback failures still release drain
  assert.equal(tracker.pendingCount(), 1);
  pending[3].args.at(-1)(new Error('destroy failed'));
  await drained;
  assert.equal(tracker.pendingCount(), 0);
  assert.equal(idle, true);
});

test('methods without caller callbacks are still tracked; callbacks and original results/errors propagate', async () => {
  const store = { value: 0 };
  let callback;
  store.set = (id, session, done) => { callback = done; return 'original-result'; };
  const tracker = trackSessionOperations(store);

  assert.equal(store.set('id', {}), 'original-result'); // no caller callback; tracker injects one
  assert.equal(tracker.pendingCount(), 1);
  callback(null);
  await tracker.waitForIdle();
  assert.equal(tracker.pendingCount(), 0);
});

test('synchronous method failures release pending operation count and propagate', () => {
  const store = { get() { throw new Error('sync get failure'); } };
  // Leave other tracked methods absent; wrapper only instruments existing methods.
  const tracker = trackSessionOperations(store);
  assert.throws(() => store.get('id', () => {}), /sync get failure/);
  assert.equal(tracker.pendingCount(), 0);
});
