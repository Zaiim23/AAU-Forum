'use strict';

const {
  generateOtp: defaultGenerateOtp,
  hashOtp: defaultHashOtp
} = require('./otpService');

const OTP_PATTERN = /^[0-9]{6}$/;
const HMAC_HASH_LENGTH = 32;

const LOCAL_PART_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

const INVALID_CONFIGURATION = 'INVALID_CONFIGURATION';
const INVALID_EMAIL = 'INVALID_EMAIL';
const OTP_GENERATION_FAILED = 'OTP_GENERATION_FAILED';
const OTP_HASH_FAILED = 'OTP_HASH_FAILED';
const OTP_STORE_FAILED = 'OTP_STORE_FAILED';
const EMAIL_DELIVERY_FAILED = 'EMAIL_DELIVERY_FAILED';

const DEFAULT_SUBJECT = 'Your AAU-Forum login code';

class EmailOtpServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EmailOtpServiceError';
    this.code = code;
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidDomain(domain) {
  if (domain.length > 253) return false;

  const labels = domain.split('.');
  if (labels.length < 2) return false;

  return labels.every(label => DOMAIN_LABEL_PATTERN.test(label));
}

function isValidEmailAddress(value) {
  if (!isNonEmptyString(value)) return false;

  const trimmed = value.trim();
  if (trimmed.length > 254 || /\s/.test(trimmed)) return false;

  const parts = trimmed.split('@');
  if (parts.length !== 2) return false;

  const [local, domain] = parts;
  if (!local || local.length > 64) return false;
  if (!LOCAL_PART_PATTERN.test(local)) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;

  return isValidDomain(domain);
}

function isValidTransportObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createEmailOtpService(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new EmailOtpServiceError(INVALID_CONFIGURATION, 'Email OTP service configuration is invalid');
  }

  const {
    otpStore,
    emailDelivery,
    otpSecret,
    generateOtp,
    hashOtp,
    subject
  } = options;

  if (!isValidTransportObject(otpStore) || typeof otpStore.save !== 'function') {
    throw new EmailOtpServiceError(INVALID_CONFIGURATION, 'OTP store is invalid');
  }

  if (!isValidTransportObject(emailDelivery) || typeof emailDelivery.sendEmail !== 'function') {
    throw new EmailOtpServiceError(INVALID_CONFIGURATION, 'Email delivery is invalid');
  }

  if (!isNonEmptyString(otpSecret)) {
    throw new EmailOtpServiceError(INVALID_CONFIGURATION, 'OTP secret is invalid');
  }

  const configuredGenerateOtp = generateOtp === undefined ? defaultGenerateOtp : generateOtp;
  const configuredHashOtp = hashOtp === undefined ? defaultHashOtp : hashOtp;
  const configuredSubject = subject === undefined ? DEFAULT_SUBJECT : subject;

  if (typeof configuredGenerateOtp !== 'function') {
    throw new EmailOtpServiceError(INVALID_CONFIGURATION, 'OTP generator is invalid');
  }

  if (typeof configuredHashOtp !== 'function') {
    throw new EmailOtpServiceError(INVALID_CONFIGURATION, 'OTP hash function is invalid');
  }

  if (
    !isNonEmptyString(configuredSubject) ||
    /[\r\n]/.test(configuredSubject)
  ) {
    throw new EmailOtpServiceError(INVALID_CONFIGURATION, 'Email subject is invalid');
  }

  async function requestOtp(email) {
    if (!isValidEmailAddress(email)) {
      throw new EmailOtpServiceError(INVALID_EMAIL, 'Invalid email address');
    }

    const normalizedEmail = email.trim().toLowerCase();

    let otp;
    try {
      otp = configuredGenerateOtp();
    } catch {
      throw new EmailOtpServiceError(OTP_GENERATION_FAILED, 'OTP generation failed');
    }

    if (typeof otp !== 'string' || !OTP_PATTERN.test(otp)) {
      throw new EmailOtpServiceError(OTP_GENERATION_FAILED, 'OTP generation failed');
    }

    let hash;
    try {
      hash = configuredHashOtp(otp, otpSecret);
    } catch {
      throw new EmailOtpServiceError(OTP_HASH_FAILED, 'OTP hashing failed');
    }

    if (!Buffer.isBuffer(hash) || hash.length !== HMAC_HASH_LENGTH) {
      throw new EmailOtpServiceError(OTP_HASH_FAILED, 'OTP hashing failed');
    }

    try {
      await otpStore.save(normalizedEmail, hash);
    } catch {
      throw new EmailOtpServiceError(OTP_STORE_FAILED, 'OTP persistence failed');
    }

    const message = {
      to: normalizedEmail,
      subject: configuredSubject,
      text: `Your AAU-Forum one-time login code is ${otp}. Use it to sign in.`
    };

    try {
      await emailDelivery.sendEmail(message);
    } catch {
      throw new EmailOtpServiceError(EMAIL_DELIVERY_FAILED, 'Email delivery failed');
    }
  }

  return { requestOtp };
}

module.exports = {
  createEmailOtpService,
  EmailOtpServiceError
};
