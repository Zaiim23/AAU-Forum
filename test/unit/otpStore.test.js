'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOtpStore } = require('../../services/otpStore');
const { hashOtp } = require('../../services/otpService');

const SECRET = 'unit-test-secret';
const OTP = '123456';
const WRONG_OTP = '123457';
const KEY = 'user@example.com';
const OTHER_KEY = 'other@example.com';
const LIFETIME_MS = 300_000;

function makeStore(overrides = {}) {
  let now = 1_000;
  const store = createOtpStore({
    lifetimeMs: LIFETIME_MS,
    maxFailedAttempts: 3,
    clock: () => now,
    ...overrides
  });
  return {
    store,
    setNow(value) { now = value; },
    getNow() { return now; }
  };
}

function hashFor(otp = OTP, secret = SECRET) {
  return hashOtp(otp, secret);
}

test('createOtpStore creates a store with valid configuration', () => {
  const { store } = makeStore();
  assert.equal(typeof store.save, 'function');
  assert.equal(typeof store.verify, 'function');
  assert.equal(typeof store.invalidate, 'function');
});

test('createOtpStore uses safe defaults when options are omitted', () => {
  const store = createOtpStore();
  assert.equal(typeof store.save, 'function');
  store.save(KEY, hashFor());
  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('createOtpStore rejects invalid configuration', () => {
  for (const options of [null, undefined, 1, true, 'x', [], () => {}]) {
    assert.throws(() => createOtpStore(options), TypeError);
  }

  for (const lifetimeMs of [undefined, null, 0, -1, -100, 1.5, NaN, Infinity, -Infinity, '1000', {}, [], true]) {
    assert.throws(() => createOtpStore({ lifetimeMs }), TypeError);
  }

  for (const maxFailedAttempts of [undefined, null, 0, -1, 1.5, NaN, Infinity, -Infinity, '3', {}, [], true]) {
    assert.throws(() => createOtpStore({ maxFailedAttempts }), TypeError);
  }

  for (const clock of [undefined, null, 0, 'now', {}, [], true]) {
    assert.throws(() => createOtpStore({ clock }), TypeError);
  }
});

test('createOtpStore rejects a clock returning invalid values', () => {
  for (const value of [undefined, null, -1, 1.5, NaN, Infinity, -Infinity, '1000', {}, [], true]) {
    const store = createOtpStore({ clock: () => value });
    assert.throws(() => store.save(KEY, hashFor()), TypeError);
  }
});

test('save stores a valid 32-byte hash', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());
  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('save rejects invalid identifiers', () => {
  const { store } = makeStore();
  const hash = hashFor();

  for (const key of [undefined, null, '', '   ', '\t', '\n', 0, 1, true, false, {}, [], Symbol('key')]) {
    assert.throws(() => store.save(key, hash), TypeError);
  }
});

test('verify safely rejects invalid identifiers', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());

  for (const key of [undefined, null, '', '   ', '\t', '\n', 0, 1, true, false, {}, [], Symbol('key')]) {
    assert.doesNotThrow(() => store.verify(key, OTP, SECRET));
    assert.equal(store.verify(key, OTP, SECRET), false);
  }
});

test('invalidate safely rejects invalid identifiers and missing entries', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());

  for (const key of [undefined, null, '', '   ', '\t', '\n', 0, 1, true, false, {}, [], Symbol('key')]) {
    assert.doesNotThrow(() => store.invalidate(key));
    assert.equal(store.invalidate(key), undefined);
  }

  assert.equal(store.invalidate('missing'), undefined);
  assert.equal(store.verify('missing', OTP, SECRET), false);
});

test('save rejects invalid hash types and lengths', () => {
  const { store } = makeStore();
  const validHash = hashFor();
  const invalidHashes = [
    undefined,
    null,
    '',
    validHash.toString('hex'),
    'x'.repeat(32),
    Buffer.alloc(0),
    Buffer.alloc(31),
    Buffer.alloc(33),
    validHash.subarray(0, 31),
    Buffer.concat([validHash, Buffer.from([0])]),
    new Uint8Array(32),
    [],
    {},
    0,
    true
  ];

  for (const hash of invalidHashes) {
    assert.throws(() => store.save(KEY, hash), TypeError);
  }
});

test('save copies the supplied hash instead of retaining a mutable reference', () => {
  const { store } = makeStore();
  const hash = hashFor();
  store.save(KEY, hash);

  hash.fill(0);

  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('correct OTP verifies successfully', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());
  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('incorrect OTP or incorrect secret is rejected', () => {
  const { store } = makeStore({ maxFailedAttempts: 100 });
  store.save(KEY, hashFor());

  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  assert.equal(store.verify(KEY, OTP, 'different-secret'), false);
  assert.equal(store.verify(KEY, OTP, ''), false);
  assert.equal(store.verify(KEY, OTP, undefined), false);
  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('malformed OTP values are rejected without consuming the OTP', () => {
  const { store } = makeStore({ maxFailedAttempts: 100 });
  store.save(KEY, hashFor());

  for (const otp of ['', '12345', '1234567', '12345a', '123456 ', ' 123456', '123456\n', 123456, null, undefined, {}, [], true, Symbol('123456')]) {
    assert.equal(store.verify(KEY, otp, SECRET), false);
  }

  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('failed attempts are counted internally', () => {
  const { store } = makeStore({ maxFailedAttempts: 3 });
  store.save(KEY, hashFor());

  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('maximum failed attempts invalidates OTP', () => {
  const { store } = makeStore({ maxFailedAttempts: 2 });
  store.save(KEY, hashFor());

  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
  assert.equal(store.invalidate(KEY), undefined);
});

test('maximum failed attempts of one invalidates after first incorrect OTP', () => {
  const { store } = makeStore({ maxFailedAttempts: 1 });
  store.save(KEY, hashFor());

  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});

test('malformed attempts count toward maximum failed attempts', () => {
  const { store } = makeStore({ maxFailedAttempts: 1 });
  store.save(KEY, hashFor());

  assert.equal(store.verify(KEY, 'not-a-code', SECRET), false);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});

test('successful verification consumes OTP immediately', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());

  assert.equal(store.verify(KEY, OTP, SECRET), true);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
  assert.equal(store.invalidate(KEY), undefined);
});

test('repeated verification attempts cannot consume same OTP successfully more than once', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());

  const results = [
    store.verify(KEY, OTP, SECRET),
    store.verify(KEY, OTP, SECRET),
    store.verify(KEY, OTP, SECRET)
  ];

  assert.deepEqual(results, [true, false, false]);
});

test('concurrent-style synchronous verification cannot consume same OTP successfully more than once', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());

  const first = store.verify(KEY, OTP, SECRET);
  const second = store.verify(KEY, OTP, SECRET);

  assert.equal(first, true);
  assert.equal(second, false);
});

test('OTP immediately before expiration is accepted', () => {
  const { store, setNow } = makeStore({ lifetimeMs: 100 });
  store.save(KEY, hashFor());

  setNow(1_099);
  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('expiration timestamp overflow is rejected', () => {
  const store = createOtpStore({ lifetimeMs: 1, clock: () => Number.MAX_SAFE_INTEGER });
  assert.throws(() => store.save(KEY, hashFor()), TypeError);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});

test('existing valid entry remains intact if replacement save fails due to expiration overflow', () => {
  const { store, setNow } = makeStore({ lifetimeMs: 100 });
  const originalHash = hashFor('111111');
  const replacementHash = hashFor('222222');
  store.save(KEY, originalHash);

  setNow(Number.MAX_SAFE_INTEGER - 99);
  assert.throws(() => store.save(KEY, replacementHash), TypeError);

  setNow(1_099);
  assert.equal(store.verify(KEY, '111111', SECRET), true);
  assert.equal(store.verify(KEY, '222222', SECRET), false);
});

test('expiration timestamp accepted when sum is exactly Number.MAX_SAFE_INTEGER', () => {
  const store = createOtpStore({ lifetimeMs: 100, clock: () => Number.MAX_SAFE_INTEGER - 100 });
  assert.doesNotThrow(() => store.save(KEY, hashFor()));
  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('OTP expires at expiration boundary', () => {
  const { store, setNow } = makeStore({ lifetimeMs: 100 });
  store.save(KEY, hashFor());

  setNow(1_100);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});

test('OTP after expiration is rejected', () => {
  const { store, setNow } = makeStore({ lifetimeMs: 100 });
  store.save(KEY, hashFor());

  setNow(1_101);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});

test('expired entry is removed when accessed', () => {
  const { store, setNow } = makeStore({ lifetimeMs: 100 });
  store.save(KEY, hashFor());

  setNow(1_100);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
  assert.equal(store.invalidate(KEY), undefined);
});

test('boundary behavior around expiration is deterministic', () => {
  const { store, setNow } = makeStore({ lifetimeMs: 100 });
  store.save(KEY, hashFor());

  setNow(1_099);
  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);

  store.save(KEY, hashFor());
  setNow(1_199);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});

test('issuing new OTP for same identifier invalidates previous OTP', () => {
  const { store } = makeStore();
  const firstHash = hashFor('111111');
  const secondHash = hashFor('222222');

  store.save(KEY, firstHash);
  store.save(KEY, secondHash);

  assert.equal(store.verify(KEY, '111111', SECRET), false);
  assert.equal(store.verify(KEY, '222222', SECRET), true);
});

test('issuing new OTP resets failed attempts', () => {
  const { store } = makeStore({ maxFailedAttempts: 2 });
  store.save(KEY, hashFor('111111'));

  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  store.save(KEY, hashFor(OTP));

  assert.equal(store.verify(KEY, OTP, SECRET), true);
});

test('only one active OTP exists per identifier', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor('111111'));
  store.save(KEY, hashFor('222222'));

  assert.equal(store.verify(KEY, '111111', SECRET), false);
  assert.equal(store.verify(KEY, '222222', SECRET), true);
});

test('explicit invalidation removes OTP', () => {
  const { store } = makeStore();
  store.save(KEY, hashFor());

  assert.equal(store.invalidate(KEY), undefined);
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});

test('invalidating missing OTP is handled safely', () => {
  const { store } = makeStore();
  assert.doesNotThrow(() => store.invalidate('missing'));
  assert.equal(store.invalidate('missing'), undefined);
});

test('multiple identifiers are independent', () => {
  const { store } = makeStore({ maxFailedAttempts: 1 });
  const firstHash = hashFor('111111');
  const secondHash = hashFor('222222', 'other-secret');

  store.save(KEY, firstHash);
  store.save(OTHER_KEY, secondHash);

  assert.equal(store.verify(KEY, '111111', SECRET), true);
  assert.equal(store.verify(OTHER_KEY, '222222', 'other-secret'), true);
});

test('failed attempts on one identifier do not affect another', () => {
  const { store } = makeStore({ maxFailedAttempts: 1 });
  store.save(KEY, hashFor('111111'));
  store.save(OTHER_KEY, hashFor('222222'));

  assert.equal(store.verify(KEY, WRONG_OTP, SECRET), false);
  assert.equal(store.verify(KEY, '111111', SECRET), false);
  assert.equal(store.verify(OTHER_KEY, '222222', SECRET), true);
});

test('clock injection provides deterministic tests without sleeps', () => {
  let now = 0;
  const store = createOtpStore({ lifetimeMs: 50, maxFailedAttempts: 1, clock: () => now });
  store.save(KEY, hashFor());

  now = 49;
  assert.equal(store.verify(KEY, OTP, SECRET), true);
  now = 50;
  store.save(KEY, hashFor());
  now = 100;
  assert.equal(store.verify(KEY, OTP, SECRET), false);
});
