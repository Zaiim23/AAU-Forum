'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { generateOtp, hashOtp, verifyOtp } = require('../../services/otpService');

const TEST_SECRET = 'unit-test-secret';
const OTHER_SECRET = 'different-unit-test-secret';
const OTP = '123456';

test('generateOtp always returns exactly six ASCII digits', () => {
  for (let index = 0; index < 100; index += 1) {
    const otp = generateOtp();
    assert.equal(typeof otp, 'string');
    assert.equal(otp.length, 6);
    assert.match(otp, /^[0-9]{6}$/);
  }
});

test('generateOtp uses crypto.randomInt with a zero-inclusive six-digit range', t => {
  const randomInt = t.mock.method(crypto, 'randomInt', () => 0);
  t.after(() => randomInt.mock.restore());

  assert.equal(generateOtp(), '000000');
  assert.equal(randomInt.mock.callCount(), 1);
  assert.deepEqual(randomInt.mock.calls[0].arguments, [0, 1_000_000]);
});

test('generateOtp preserves leading zeroes', t => {
  const values = [0, 1, 9, 10, 99, 999, 1000, 9999, 10000, 99999, 999999];

  for (const value of values) {
    const randomInt = t.mock.method(crypto, 'randomInt', () => value);
    try {
      const otp = generateOtp();
      assert.equal(otp, value.toString().padStart(6, '0'));
      assert.equal(otp.length, 6);
    } finally {
      randomInt.mock.restore();
    }
  }
});

test('generateOtp includes upper boundary 999999', t => {
  const randomInt = t.mock.method(crypto, 'randomInt', () => 999999);
  t.after(() => randomInt.mock.restore());

  assert.equal(generateOtp(), '999999');
  assert.equal(randomInt.mock.calls[0].arguments[1], 1_000_000);
});

test('hashOtp uses HMAC-SHA256 and returns a 32-byte Buffer', () => {
  const hash = hashOtp(OTP, TEST_SECRET);
  assert.ok(Buffer.isBuffer(hash));
  assert.equal(hash.length, 32);
  assert.ok(/^[0-9a-f]{64}$/i.test(hash.toString('hex')));
});

test('hashOtp is deterministic for identical OTP and secret', () => {
  const first = hashOtp(OTP, TEST_SECRET);
  const second = hashOtp(OTP, TEST_SECRET);
  assert.ok(first.equals(second));
});

test('hashOtp differs for different OTPs', () => {
  assert.ok(!hashOtp('123456', TEST_SECRET).equals(hashOtp('123457', TEST_SECRET)));
});

test('hashOtp requires a separate secret', () => {
  assert.ok(!hashOtp(OTP, TEST_SECRET).equals(hashOtp(OTP, OTHER_SECRET)));
});

test('verifyOtp accepts a correct six-digit OTP and matching hash/secret', () => {
  const hash = hashOtp(OTP, TEST_SECRET);
  assert.equal(verifyOtp(OTP, hash, TEST_SECRET), true);
});

test('verifyOtp accepts leading-zero OTPs', () => {
  const otp = '000001';
  assert.equal(verifyOtp(otp, hashOtp(otp, TEST_SECRET), TEST_SECRET), true);
  assert.equal(verifyOtp('000000', hashOtp('000000', TEST_SECRET), TEST_SECRET), true);
});

test('verifyOtp rejects incorrect OTPs', () => {
  const hash = hashOtp(OTP, TEST_SECRET);
  assert.equal(verifyOtp('123457', hash, TEST_SECRET), false);
  assert.equal(verifyOtp('000000', hash, TEST_SECRET), false);
});

test('verifyOtp rejects incorrect secrets', () => {
  const hash = hashOtp(OTP, TEST_SECRET);
  assert.equal(verifyOtp(OTP, hash, OTHER_SECRET), false);
  assert.equal(verifyOtp(OTP, hash, ''), false);
  assert.equal(verifyOtp(OTP, hash, undefined), false);
  assert.equal(verifyOtp(OTP, hash, null), false);
});

test('hashOtp rejects missing or invalid secrets', () => {
  const invalidSecrets = [
    undefined,
    null,
    '',
    '   ',
    0,
    1,
    true,
    false,
    {},
    [],
    Symbol('secret'),
    Buffer.from(TEST_SECRET)
  ];

  for (const secret of invalidSecrets) {
    assert.throws(() => hashOtp(OTP, secret), TypeError);
  }
});

test('verifyOtp safely rejects missing or invalid secrets without throwing', () => {
  const hash = hashOtp(OTP, TEST_SECRET);
  const invalidSecrets = [undefined, null, '', '   ', 0, 1, true, false, {}, [], Symbol('secret'), Buffer.from(TEST_SECRET)];

  for (const secret of invalidSecrets) {
    assert.doesNotThrow(() => verifyOtp(OTP, hash, secret));
    assert.equal(verifyOtp(OTP, hash, secret), false);
  }
});

test('malformed OTP values are rejected', () => {
  const hash = hashOtp(OTP, TEST_SECRET);
  const malformed = [
    '',
    '12345',
    '1234567',
    '12345a',
    '12345A',
    'a12345',
    '123-45',
    '123 45',
    '123456 ',
    ' 123456',
    '123456\n',
    '123456\r',
    '123456\t',
    '123456\n123456',
    '000000\n',
    '\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16',
    '\u0966\u0967\u0968\u0969\u096A\u096B',
    '123456.0',
    '123456789',
    '1234',
    '1234\n56'
  ];

  for (const value of malformed) {
    assert.equal(verifyOtp(value, hash, TEST_SECRET), false);
    assert.throws(() => hashOtp(value, TEST_SECRET), TypeError);
  }
});

test('unexpected OTP input types are safely rejected', () => {
  const hash = hashOtp(OTP, TEST_SECRET);
  const invalidInputs = [
    undefined,
    null,
    123456,
    123456.0,
    0,
    1,
    NaN,
    Infinity,
    -Infinity,
    true,
    false,
    {},
    { toString() { return '123456'; } },
    [],
    ['1', '2', '3', '4', '5', '6'],
    () => '123456',
    new String(OTP),
    Symbol('123456'),
    BigInt(123456),
    Buffer.from(OTP),
    new Uint8Array(Buffer.from(OTP))
  ];

  for (const value of invalidInputs) {
    assert.doesNotThrow(() => verifyOtp(value, hash, TEST_SECRET));
    assert.equal(verifyOtp(value, hash, TEST_SECRET), false);
    assert.throws(() => hashOtp(value, TEST_SECRET), TypeError);
  }
});

test('verifyOtp rejects invalid expected hash values without throwing', () => {
  const invalidHashes = [
    undefined,
    null,
    '',
    '0'.repeat(64),
    hashOtp(OTP, TEST_SECRET).toString('hex'),
    Buffer.alloc(0),
    Buffer.alloc(31),
    Buffer.alloc(33),
    Buffer.alloc(32, 0xff),
    [],
    {},
    0,
    true
  ];

  for (const expectedHash of invalidHashes) {
    assert.doesNotThrow(() => verifyOtp(OTP, expectedHash, TEST_SECRET));
    assert.equal(verifyOtp(OTP, expectedHash, TEST_SECRET), false);
  }
});

test('incompatible hash lengths are rejected before timingSafeEqual', t => {
  const timingSafeEqual = t.mock.method(crypto, 'timingSafeEqual', () => {
    throw new Error('must not be called');
  });
  t.after(() => timingSafeEqual.mock.restore());

  assert.equal(verifyOtp(OTP, Buffer.alloc(31), TEST_SECRET), false);
  assert.equal(verifyOtp(OTP, Buffer.alloc(33), TEST_SECRET), false);
  assert.equal(verifyOtp(OTP, Buffer.alloc(0), TEST_SECRET), false);
  assert.equal(timingSafeEqual.mock.callCount(), 0);
});

test('matching valid hash lengths use crypto.timingSafeEqual', t => {
  const hash = hashOtp(OTP, TEST_SECRET);
  const timingSafeEqual = t.mock.method(crypto, 'timingSafeEqual', crypto.timingSafeEqual);
  t.after(() => timingSafeEqual.mock.restore());

  assert.equal(verifyOtp(OTP, hash, TEST_SECRET), true);
  assert.equal(timingSafeEqual.mock.callCount(), 1);
  const [actual, expected] = timingSafeEqual.mock.calls[0].arguments;
  assert.equal(actual.length, expected.length);
  assert.ok(Buffer.isBuffer(actual));
  assert.ok(Buffer.isBuffer(expected));
});

test('verifyOtp does not throw if timingSafeEqual unexpectedly throws', t => {
  const hash = hashOtp(OTP, TEST_SECRET);
  const timingSafeEqual = t.mock.method(crypto, 'timingSafeEqual', () => {
    throw new Error('unexpected');
  });
  t.after(() => timingSafeEqual.mock.restore());

  assert.doesNotThrow(() => verifyOtp(OTP, hash, TEST_SECRET));
  assert.equal(verifyOtp(OTP, hash, TEST_SECRET), false);
});
