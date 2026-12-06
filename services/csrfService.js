'use strict';

const crypto = require('node:crypto');

const CSRF_TOKEN_BYTES = 32;
const CSRF_TOKEN_LENGTH = CSRF_TOKEN_BYTES * 2;
const CSRF_TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const CSRF_SESSION_KEY = 'csrfToken';
const CSRF_BODY_FIELD = '_csrf';
const CSRF_HEADER_NAME = 'X-CSRF-Token';

function generateCsrfToken() {
  return crypto.randomBytes(CSRF_TOKEN_BYTES).toString('hex');
}

function isValidCsrfToken(value) {
  return typeof value === 'string' && CSRF_TOKEN_PATTERN.test(value);
}

function csrfTokensEqual(expected, provided) {
  if (!isValidCsrfToken(expected) || !isValidCsrfToken(provided)) return false;

  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  if (expectedBytes.length !== providedBytes.length) return false;

  return crypto.timingSafeEqual(expectedBytes, providedBytes);
}

module.exports = {
  CSRF_TOKEN_BYTES,
  CSRF_TOKEN_LENGTH,
  CSRF_TOKEN_PATTERN,
  CSRF_SESSION_KEY,
  CSRF_BODY_FIELD,
  CSRF_HEADER_NAME,
  generateCsrfToken,
  isValidCsrfToken,
  csrfTokensEqual
};
