'use strict';

const crypto = require('node:crypto');

const OTP_LENGTH = 6;
const OTP_MODULUS = 10 ** OTP_LENGTH;
const HMAC_ALGORITHM = 'sha256';
const HMAC_HASH_LENGTH = 32;
const OTP_PATTERN = /^[0-9]{6}$/;

function generateOtp() {
  return crypto.randomInt(0, OTP_MODULUS).toString().padStart(OTP_LENGTH, '0');
}

function isValidOtp(value) {
  return typeof value === 'string' && OTP_PATTERN.test(value);
}

function isValidSecret(secret) {
  return typeof secret === 'string' && secret.trim().length > 0;
}

function requireValidOtp(otp) {
  if (!isValidOtp(otp)) {
    throw new TypeError('OTP must be a six-digit string');
  }
}

function requireValidSecret(secret) {
  if (!isValidSecret(secret)) {
    throw new TypeError('secret must be a non-empty string');
  }
}

function hashOtp(otp, secret) {
  requireValidOtp(otp);
  requireValidSecret(secret);

  return crypto
    .createHmac(HMAC_ALGORITHM, secret)
    .update(otp, 'utf8')
    .digest();
}

function verifyOtp(otp, expectedHash, secret) {
  try {
    if (!isValidOtp(otp)) return false;
    if (!isValidSecret(secret)) return false;
    if (!Buffer.isBuffer(expectedHash)) return false;
    if (expectedHash.length !== HMAC_HASH_LENGTH) return false;

    const actualHash = hashOtp(otp, secret);
    if (actualHash.length !== expectedHash.length) return false;

    return crypto.timingSafeEqual(actualHash, expectedHash);
  } catch {
    return false;
  }
}

module.exports = {
  generateOtp,
  hashOtp,
  verifyOtp
};
