'use strict';

const mongoose = require('mongoose');

const OBJECT_ID_HEX_PATTERN = /^[a-f0-9]{24}$/i;
const MongooseObjectId = mongoose.Types.ObjectId;
const trustedObjectIdToHexString = MongooseObjectId.prototype.toHexString;
const OBJECT_ID_DATA_FIELDS = ['i0', 'i1', 'i2', 'i3'];
const UINT32_MAX = 0xffffffff;

function isValidObjectIdString(value) {
  if (typeof value !== 'string' || value.length !== 24 || !OBJECT_ID_HEX_PATTERN.test(value)) return false;

  try { return mongoose.isObjectIdOrHexString(value); }
  catch { return false; }
}

function hasValidObjectIdData(value) {
  try {
    return OBJECT_ID_DATA_FIELDS.every(name => {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      return (
        descriptor !== undefined &&
        Object.prototype.hasOwnProperty.call(descriptor, 'value') &&
        Number.isSafeInteger(descriptor.value) &&
        descriptor.value >= 0 &&
        descriptor.value <= UINT32_MAX
      );
    });
  } catch { return false; }
}

function canonicalObjectId(value) {
  if (value instanceof MongooseObjectId) {
    try {
      // Require BSON's own numeric data before trusted serialization; don't invoke attacker conversion or accessors.
      if (!hasValidObjectIdData(value)) return null;
      // Call trusted prototype serialization explicitly; instance-owned conversion hooks are ignored.
      const hexadecimal = trustedObjectIdToHexString.call(value);
      if (isValidObjectIdString(hexadecimal)) return hexadecimal.toLowerCase();
    } catch { /* Reject forged + malformed ObjectId-like values. */ }
    return null;
  }
  if (isValidObjectIdString(value)) return value.toLowerCase();
  return null;
}

function isValidObjectId(value) {
  return canonicalObjectId(value) !== null;
}

module.exports = {
  OBJECT_ID_HEX_PATTERN,
  isValidObjectId,
  isValidObjectIdString,
  canonicalObjectId
};
