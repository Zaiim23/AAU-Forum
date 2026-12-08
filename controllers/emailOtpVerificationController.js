'use strict';

const { isValidEmailAddress, normalizeEmail } = require('./emailOtpController');
const { logSafeError } = require('../services/safeLogging');
const { isValidObjectId: isValidStrictObjectId } = require('../services/objectIdValidation');

const OTP_PATTERN = /^[0-9]{6}$/;
const GENERIC_FAILURE_MESSAGE = 'Unable to verify login code.';
const INVALID_INPUT_MESSAGE = 'A valid email address and six-digit code are required.';
const SERVICE_FAILURE_MESSAGE = 'Unable to verify login code. Please try again later.';

function isValidOtp(value) {
  return typeof value === 'string' && OTP_PATTERN.test(value);
}

function isSafeNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function hasValidObjectId(value) {
  if (value === null || value === undefined) return false;
  return isValidStrictObjectId(value);
}

function isValidUserModel(userModel) {
  return (
    userModel !== null &&
    (typeof userModel === 'object' || typeof userModel === 'function') &&
    !Array.isArray(userModel) &&
    typeof userModel.findOne === 'function'
  );
}

function isValidOtpStore(otpStore) {
  return (
    otpStore !== null &&
    typeof otpStore === 'object' &&
    !Array.isArray(otpStore) &&
    typeof otpStore.verify === 'function'
  );
}

function createEmailOtpVerificationController({
  userModel,
  otpStore,
  otpSecret,
  establishAuthenticatedSession
} = {}) {
  if (!isValidUserModel(userModel)) {
    throw new TypeError('A user model with findOne() is required.');
  }
  if (!isValidOtpStore(otpStore)) {
    throw new TypeError('An OTP store with verify() is required.');
  }
  if (typeof otpSecret !== 'string' || otpSecret.trim().length === 0) {
    throw new TypeError('A non-empty OTP HMAC secret is required.');
  }
  if (typeof establishAuthenticatedSession !== 'function') {
    throw new TypeError('establishAuthenticatedSession is required.');
  }

  return async function verifyOtp(req, res) {
    const body = req?.body;
    const rawEmail = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.email : undefined;
    const otp = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.otp : undefined;

    if (!isValidEmailAddress(rawEmail) || !isValidOtp(otp)) {
      return res.status(400).json({ ok: false, message: INVALID_INPUT_MESSAGE });
    }

    const email = normalizeEmail(rawEmail);

    let verified;
    try {
      // Always consult OTP verification first, so unknown/unverified accounts are not distinguishable by this ordering.
      verified = await otpStore.verify(email, otp, otpSecret);
    } catch (error) {
      // OTP storage/database errors are generic; do not expose hashes, secrets, or internals.
      logSafeError('Email OTP verification store failed', error);
      return res.status(503).json({ ok: false, message: SERVICE_FAILURE_MESSAGE });
    }

    // Only exact successful verification proceeds; a consumed OTP is never restored or recreated.
    if (verified !== true) {
      return res.status(401).json({ ok: false, message: GENERIC_FAILURE_MESSAGE });
    }

    let user;
    try {
      user = await userModel.findOne({ emailNormalized: email });
    } catch (error) {
      // Do not expose database or internal error details; OTP may already have been consumed.
      logSafeError('Email OTP user lookup failed', error);
      return res.status(503).json({ ok: false, message: SERVICE_FAILURE_MESSAGE });
    }

    // Unknown, unverified, and malformed accounts all fail identically; no session is established.
    if (!user || !hasValidObjectId(user._id) || !isSafeNonNegativeInteger(user.sessionVersion)) {
      return res.status(401).json({ ok: false, message: GENERIC_FAILURE_MESSAGE });
    }

    const sessionVersion = user.sessionVersion;
    const userId = user._id.toString();

    if (user.emailVerified !== true) {
      // First-time verification: atomically mark verified only after OTP consumption; do not change sessionVersion.
      if (typeof userModel.findOneAndUpdate !== 'function') {
        return res.status(503).json({ ok: false, message: SERVICE_FAILURE_MESSAGE });
      }
      try {
        const verifiedUser = await userModel.findOneAndUpdate(
          {
            _id: user._id,
            emailNormalized: email,
            emailVerified: false,
            sessionVersion
          },
          { $set: { emailVerified: true, emailVerifiedAt: new Date() } },
          { new: true, runValidators: true }
        );
        if (!verifiedUser) return res.status(401).json({ ok: false, message: GENERIC_FAILURE_MESSAGE });
      } catch (error) {
        // OTP remains consumed; return sanitized error and never create a session before verification persistence.
        logSafeError('Email OTP verification persistence failed', error);
        return res.status(503).json({ ok: false, message: SERVICE_FAILURE_MESSAGE });
      }
    }

    try {
      await establishAuthenticatedSession(req.session, {
        userId,
        sessionVersion
      });
    } catch {
      // If OTP was consumed but session setup fails, do not restore/recreate the token.
      return res.status(503).json({ ok: false, message: SERVICE_FAILURE_MESSAGE });
    }

    return res.status(200).json({ ok: true, message: 'Login code verified.' });
  };
}

module.exports = {
  createEmailOtpVerificationController,
  isValidOtp
};
