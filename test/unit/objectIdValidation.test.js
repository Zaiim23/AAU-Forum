'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  canonicalObjectId,
  isValidObjectId,
  isValidObjectIdString
} = require('../../services/objectIdValidation');

const VALID_HEX = '0123456789abcdef01234567';
const VALID_UPPERCASE = VALID_HEX.toUpperCase();

function maliciousObject(overrides = {}) {
  return {
    toString() { this.toStringCalled = true; return VALID_HEX; },
    toJSON() { this.toJSONCalled = true; return VALID_HEX; },
    ...overrides
  };
}

const INVALID_VALUES = [
  '',
  ' ',
  ` ${VALID_HEX}`,
  `${VALID_HEX} `,
  `\t${VALID_HEX}`,
  `${VALID_HEX}\n`,
  VALID_HEX.slice(1),
  VALID_HEX.slice(1).toUpperCase(),
  `${VALID_HEX}0`,
  VALID_HEX.slice(0, 23) + 'g',
  '0123456789abcdef0123456',
  '0123456789abcdef012345678',
  '123456789012',
  'not-an-object-id',
  'post-1',
  '[object Object]',
  VALID_HEX.slice(0, 12),
  VALID_HEX.slice(12),
  null,
  undefined,
  true,
  false,
  0,
  1,
  Number(VALID_HEX),
  [],
  [VALID_HEX],
  [VALID_HEX, VALID_HEX],
  [VALID_HEX, 'invalid'],
  [VALID_HEX, { $ne: null }],
  { _id: VALID_HEX },
  { id: VALID_HEX },
  { $ne: null },
  { $ne: VALID_HEX },
  { $gt: '' },
  { $gt: VALID_HEX },
  { $in: [VALID_HEX] },
  { $in: [VALID_HEX, 'invalid'] },
  { $nin: [VALID_HEX] },
  { $or: [{ _id: VALID_HEX }] },
  { $where: 'return true' },
  { toString() { return VALID_HEX; } },
  maliciousObject()
];

test('strict external ObjectId string validation accepts exactly 24 lowercase + uppercase hexadecimal characters', () => {
  assert.equal(isValidObjectIdString(VALID_HEX), true);
  assert.equal(isValidObjectIdString(VALID_UPPERCASE), true);
  assert.equal(canonicalObjectId(VALID_HEX), VALID_HEX);
  assert.equal(canonicalObjectId(VALID_UPPERCASE), VALID_HEX);
});

test('genuine Mongoose ObjectId instances accepted for trusted + external canonicalization; no arbitrary casting', () => {
  const objectId = new mongoose.Types.ObjectId(VALID_HEX);
  assert.equal(isValidObjectId(objectId), true);
  assert.equal(isValidObjectIdString(objectId), false); // External HTTP/Socket.IO IDs must be strings.
  assert.equal(canonicalObjectId(objectId), VALID_HEX);
  assert.equal(isValidObjectId(new mongoose.Types.ObjectId()), true);
});

test('genuine ObjectId instance conversion cannot be overridden + canonical output remains correct', () => {
  const objectId = new mongoose.Types.ObjectId(VALID_HEX);
  let conversionCalls = 0;
  const rejectConversion = () => { conversionCalls += 1; return 'not-a-valid-id'; };
  objectId.toString = rejectConversion;
  objectId.toJSON = rejectConversion;
  objectId.toHexString = rejectConversion;

  assert.equal(isValidObjectId(objectId), true);
  assert.equal(canonicalObjectId(objectId), VALID_HEX);
  assert.equal(conversionCalls, 0);
});

test('forged ObjectId prototype objects + Object.create are rejected + instance conversion hooks aren’t called', () => {
  let conversionCalls = 0;
  const forged = Object.create(mongoose.Types.ObjectId.prototype);
  forged.toString = () => { conversionCalls += 1; return VALID_HEX; };
  forged.toJSON = () => { conversionCalls += 1; return VALID_HEX; };
  forged.toHexString = () => { conversionCalls += 1; return VALID_HEX; };

  assert.ok(forged instanceof mongoose.Types.ObjectId); // `instanceof` alone is insufficient.
  assert.equal(isValidObjectId(forged), false);
  assert.equal(isValidObjectIdString(forged), false);
  assert.equal(canonicalObjectId(forged), null);
  assert.equal(conversionCalls, 0);
});

test('invalid conversion results + conversion exceptions safely reject ObjectId-like values', () => {
  const invalidConversionResults = [undefined, null, false, true, 0, 1, '', ' ', 'not-an-object-id', 'g'.repeat(24), 'a'.repeat(23), 'a'.repeat(25), ` ${'a'.repeat(24)}`, {}, [], Buffer.alloc(12)];
  for (const invalid of invalidConversionResults) assert.equal(isValidObjectIdString(invalid), false);

  const throwing = new mongoose.Types.ObjectId(VALID_HEX);
  Object.defineProperty(throwing, 'i0', { get() { throw new Error('conversion failed'); } });
  assert.doesNotThrow(() => canonicalObjectId(throwing));
  assert.equal(canonicalObjectId(throwing), null);

  const forged = Object.create(mongoose.Types.ObjectId.prototype);
  assert.doesNotThrow(() => canonicalObjectId(forged));
  assert.equal(canonicalObjectId(forged), null);
});

test('trusted ObjectId serialization output must itself be exactly 24 lowercase + uppercase hexadecimal', () => {
  const modulePath = require.resolve('../../services/objectIdValidation');
  const ObjectId = mongoose.Types.ObjectId;
  const originalToHexString = ObjectId.prototype.toHexString;
  const originalCacheEntry = require.cache[modulePath];
  let isolatedValidation;

  for (const invalidResult of [undefined, null, false, true, 0, 1, '', ' ', 'not-an-object-id', 'g'.repeat(24), 'a'.repeat(23), 'a'.repeat(25), ` ${'a'.repeat(24)}`, {}, [], Buffer.alloc(12)]) {
    try {
      ObjectId.prototype.toHexString = () => invalidResult;
      delete require.cache[modulePath];
      isolatedValidation = require(modulePath);
      const objectId = new ObjectId(VALID_HEX);
      assert.equal(isolatedValidation.canonicalObjectId(objectId), null);
      assert.equal(isolatedValidation.isValidObjectId(objectId), false);
    } finally {
      ObjectId.prototype.toHexString = originalToHexString;
      if (originalCacheEntry) require.cache[modulePath] = originalCacheEntry;
      else delete require.cache[modulePath];
    }
  }

  // Restore the already imported strict validation module for subsequent tests.
  if (originalCacheEntry) require.cache[modulePath] = originalCacheEntry;
  else delete require.cache[modulePath];
});

test('invalid + malformed + operator-shaped + arrays + nested + arbitrary + malicious values rejected; no conversion hooks', () => {
  for (const value of INVALID_VALUES) {
    assert.equal(isValidObjectId(value), false);
    assert.equal(isValidObjectIdString(value), false);
    assert.equal(canonicalObjectId(value), null);
  }

  const malicious = maliciousObject();
  assert.equal(isValidObjectId(malicious), false);
  assert.equal(isValidObjectIdString(malicious), false);
  assert.equal(canonicalObjectId(malicious), null);
  assert.equal(malicious.toStringCalled, undefined);
  assert.equal(malicious.toJSONCalled, undefined);
});

test('arrays containing valid + invalid + operator + nested elements cannot masquerade as single IDs + aren’t recursively accepted', () => {
  const arrays = [
    [VALID_HEX],
    [VALID_HEX.toUpperCase()],
    [new mongoose.Types.ObjectId(VALID_HEX)],
    [VALID_HEX, VALID_HEX],
    [VALID_HEX, 'invalid'],
    [VALID_HEX, null],
    [VALID_HEX, { $ne: null }],
    [[VALID_HEX]],
    [{ _id: VALID_HEX }]
  ];
  for (const value of arrays) {
    assert.equal(isValidObjectId(value), false);
    assert.equal(isValidObjectIdString(value), false);
    assert.equal(canonicalObjectId(value), null);
  }
});
