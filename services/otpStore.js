'use strict';

const { verifyOtp } = require('./otpService');

const HMAC_HASH_LENGTH = 32;
const DEFAULT_OTP_LIFETIME_MS = 5 * 60 * 1000;
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;

function isValidKey(key) {
  return typeof key === 'string' && key.trim().length > 0;
}

function requireValidKey(key) {
  if (!isValidKey(key)) {
    throw new TypeError('OTP key must be a non-empty string');
  }
}

function readClock(clock) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) return null;
  return now;
}

function createOtpStore(options) {
  if (arguments.length === 0) options = {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('OTP store options must be an object');
  }

  const hasOption = name => Object.prototype.hasOwnProperty.call(options, name);
  const lifetimeMs = hasOption('lifetimeMs') ? options.lifetimeMs : DEFAULT_OTP_LIFETIME_MS;
  const maxFailedAttempts = hasOption('maxFailedAttempts') ? options.maxFailedAttempts : DEFAULT_MAX_FAILED_ATTEMPTS;
  const clock = hasOption('clock') ? options.clock : Date.now;

  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0) {
    throw new TypeError('lifetimeMs must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxFailedAttempts) || maxFailedAttempts <= 0) {
    throw new TypeError('maxFailedAttempts must be a positive safe integer');
  }
  if (typeof clock !== 'function') {
    throw new TypeError('clock must be a function');
  }

  const entries = new Map();

  function save(key, hash) {
    requireValidKey(key);
    if (!Buffer.isBuffer(hash) || hash.length !== HMAC_HASH_LENGTH) {
      throw new TypeError('OTP hash must be a 32-byte Buffer');
    }

    const now = readClock(clock);
    if (now === null) {
      throw new TypeError('clock must return a non-negative safe integer');
    }

    const expiresAt = now + lifetimeMs;
    if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) {
      throw new TypeError('expiration timestamp must be a non-negative safe integer');
    }

    entries.set(key, {
      hash: Buffer.from(hash),
      expiresAt,
      failedAttempts: 0
    });
  }

  function verify(key, otp, secret) {
    try {
      if (!isValidKey(key)) return false;

      const entry = entries.get(key);
      if (!entry) return false;

      const now = readClock(clock);
      if (now === null) return false;

      if (now >= entry.expiresAt) {
        entries.delete(key);
        return false;
      }

      const valid = verifyOtp(otp, entry.hash, secret);
      if (valid) {
        entries.delete(key);
        return true;
      }

      entry.failedAttempts += 1;
      if (entry.failedAttempts >= maxFailedAttempts) {
        entries.delete(key);
      }
      return false;
    } catch {
      return false;
    }
  }

  function invalidate(key) {
    if (!isValidKey(key)) return;
    entries.delete(key);
  }

  return { save, verify, invalidate };
}

module.exports = { createOtpStore };
