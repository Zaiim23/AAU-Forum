'use strict';

const { verifyOtp } = require('./otpService');

const HMAC_HASH_LENGTH = 32;
const DEFAULT_OTP_LIFETIME_MS = 5 * 60 * 1000;
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;

function isValidEmailKey(key) {
  return typeof key === 'string' && key.trim().length > 0;
}

function normalizeEmailKey(key) {
  return key.trim().toLowerCase();
}

function requireValidEmailKey(key) {
  if (!isValidEmailKey(key)) {
    throw new TypeError('emailNormalized must be a non-empty string');
  }
  return normalizeEmailKey(key);
}

function readClock(clock) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) return null;
  return now;
}

function isValidOTPTokenModel(OTPToken) {
  if (OTPToken === null || (typeof OTPToken !== 'function' && typeof OTPToken !== 'object')) return false;
  if (Array.isArray(OTPToken)) return false;

  return ['findOneAndUpdate', 'findOne', 'findOneAndDelete', 'deleteOne']
    .every(method => typeof OTPToken[method] === 'function');
}

function createMongoOtpStore(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('OTP store options must be an object');
  }

  const hasOption = name => Object.prototype.hasOwnProperty.call(options, name);
  const OTPToken = options.OTPToken;
  const lifetimeMs = hasOption('lifetimeMs') ? options.lifetimeMs : DEFAULT_OTP_LIFETIME_MS;
  const maxFailedAttempts = hasOption('maxFailedAttempts') ? options.maxFailedAttempts : DEFAULT_MAX_FAILED_ATTEMPTS;
  const clock = hasOption('clock') ? options.clock : Date.now;

  if (!isValidOTPTokenModel(OTPToken)) {
    throw new TypeError('OTPToken must be an injected Mongoose model');
  }
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0) {
    throw new TypeError('lifetimeMs must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxFailedAttempts) || maxFailedAttempts <= 0) {
    throw new TypeError('maxFailedAttempts must be a positive safe integer');
  }
  if (typeof clock !== 'function') {
    throw new TypeError('clock must be a function');
  }

  function requireValidHash(hash) {
    if (!Buffer.isBuffer(hash) || hash.length !== HMAC_HASH_LENGTH) {
      throw new TypeError('OTP hash must be a 32-byte Buffer');
    }
  }

  function activeTokenFilter(token, storedHash, nowDate) {
    return {
      _id: token._id,
      otpHash: storedHash,
      expiresAt: { $gt: nowDate },
      failedAttempts: { $lt: maxFailedAttempts }
    };
  }

  async function save(emailNormalized, hash) {
    const emailKey = requireValidEmailKey(emailNormalized);
    requireValidHash(hash);

    const now = readClock(clock);
    if (now === null) {
      throw new TypeError('clock must return a non-negative safe integer');
    }

    const expiresAtMs = now + lifetimeMs;
    if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0) {
      throw new TypeError('expiration timestamp must be a non-negative safe integer');
    }

    const expiresAt = new Date(expiresAtMs);
    if (!Number.isFinite(expiresAt.getTime())) {
      throw new TypeError('expiration timestamp must be a valid Date');
    }

    await OTPToken.findOneAndUpdate(
      { emailNormalized: emailKey },
      {
        $set: {
          otpHash: Buffer.from(hash),
          expiresAt,
          failedAttempts: 0
        }
      },
      { upsert: true, returnDocument: 'after', runValidators: true }
    );
  }

  async function verify(emailNormalized, otp, secret) {
    if (!isValidEmailKey(emailNormalized)) return false;
    const emailKey = normalizeEmailKey(emailNormalized);

    const now = readClock(clock);
    if (now === null) return false;
    const nowDate = new Date(now);
    if (!Number.isFinite(nowDate.getTime())) return false;

    const token = await OTPToken.findOne({
      emailNormalized: emailKey,
      expiresAt: { $gt: nowDate },
      failedAttempts: { $lt: maxFailedAttempts }
    });
    if (!token) return false;

    const storedHash = Buffer.isBuffer(token.otpHash) ? Buffer.from(token.otpHash) : token.otpHash;
    if (!Buffer.isBuffer(storedHash) || storedHash.length !== HMAC_HASH_LENGTH) return false;

    const filter = activeTokenFilter(token, storedHash, nowDate);
    const valid = verifyOtp(otp, storedHash, secret);

    if (valid) {
      const consumed = await OTPToken.findOneAndDelete(filter);
      return consumed !== null && consumed !== undefined;
    }

    const incrementedAttempts = { $add: [{ $ifNull: ['$failedAttempts', 0] }, 1] };

    await OTPToken.findOneAndUpdate(filter, [
      {
        $set: {
          failedAttempts: incrementedAttempts,
          expiresAt: {
            $cond: [
              { $gte: [incrementedAttempts, maxFailedAttempts] },
              nowDate,
              '$expiresAt'
            ]
          }
        }
      }
    ], { updatePipeline: true });

    return false;
  }

  async function invalidate(emailNormalized) {
    if (!isValidEmailKey(emailNormalized)) return;
    await OTPToken.deleteOne({ emailNormalized: normalizeEmailKey(emailNormalized) });
  }

  return { save, verify, invalidate };
}

module.exports = { createMongoOtpStore };
