'use strict';

const { logSafeError } = require('../services/safeLogging');

const EMAIL_MAX_LENGTH = 254;
const LOCAL_PART_MAX_LENGTH = 64;
const DOMAIN_MAX_LENGTH = 253;
const LOCAL_PART_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

const GENERIC_REQUEST_MESSAGE = 'If the request is valid, a one-time login code will be sent.';
const GENERIC_FAILURE_MESSAGE = 'Unable to request a login code. Please try again later.';
const INVALID_EMAIL_MESSAGE = 'A valid email address is required.';

function isValidDomain(domain) {
  if (typeof domain !== 'string' || domain.length === 0 || domain.length > DOMAIN_MAX_LENGTH) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every(label => DOMAIN_LABEL_PATTERN.test(label));
}

function isValidEmailAddress(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > EMAIL_MAX_LENGTH || /\s/.test(trimmed)) return false;

  const parts = trimmed.split('@');
  if (parts.length !== 2) return false;

  const [local, domain] = parts;
  if (!local || local.length > LOCAL_PART_MAX_LENGTH || !LOCAL_PART_PATTERN.test(local)) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return isValidDomain(domain);
}

function normalizeEmail(value) {
  return value.trim().toLowerCase();
}

function isValidEmailOtpService(emailOtpService) {
  return (
    emailOtpService !== null &&
    typeof emailOtpService === 'object' &&
    !Array.isArray(emailOtpService) &&
    typeof emailOtpService.requestOtp === 'function'
  );
}

function createEmailOtpController({ emailOtpService } = {}) {
  if (!isValidEmailOtpService(emailOtpService)) {
    throw new TypeError('A valid emailOtpService with requestOtp() is required.');
  }

  return async function requestOtp(req, res) {
    const body = req?.body;
    const rawEmail = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.email : undefined;

    if (!isValidEmailAddress(rawEmail)) {
      return res.status(400).json({ ok: false, message: INVALID_EMAIL_MESSAGE });
    }

    const email = normalizeEmail(rawEmail);

    try {
      await emailOtpService.requestOtp(email);
    } catch (error) {
      // Do not expose OTP storage, email provider, secret, or internal service errors.
      logSafeError('Email OTP request service failed', error);
      return res.status(503).json({ ok: false, message: GENERIC_FAILURE_MESSAGE });
    }

    return res.status(202).json({ ok: true, message: GENERIC_REQUEST_MESSAGE });
  };
}

module.exports = {
  createEmailOtpController,
  isValidEmailAddress,
  normalizeEmail
};
