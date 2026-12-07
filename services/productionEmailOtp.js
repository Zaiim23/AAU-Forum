'use strict';

const { OTPToken } = require('../models/OTPToken');
const { createEmailDelivery } = require('./emailDelivery');
const { createEmailOtpService } = require('./emailOtpService');
const { createGmailApiTransport } = require('./gmailApiTransport');
const { createMongoOtpStore } = require('./mongoOtpStore');
const { isValidSessionSecret } = require('./sessionService');

const REQUIRED_ENVIRONMENT = Object.freeze([
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'GOOGLE_OAUTH_REFRESH_TOKEN',
  'EMAIL_FROM',
  'OTP_SECRET'
]);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalidEnvironment(name, detail = 'required and must be valid') {
  const requirement = detail.startsWith('must') ? detail : `is ${detail}`;
  throw new Error(`${name} ${requirement}.`);
}

function requireEnvironmentValue(environment, name) {
  const value = environment?.[name];
  if (!isNonEmptyString(value)) invalidEnvironment(name);
  if (/[\r\n\u0000]/.test(value)) invalidEnvironment(name, 'must not contain control characters');
  return value;
}

function requireCredentialEnvironment(environment, name) {
  const value = requireEnvironmentValue(environment, name);
  if (value.trim() !== value || /\s/.test(value)) invalidEnvironment(name, 'must not contain whitespace');
  return value;
}

function isValidOtpSecret(value) {
  return (
    isValidSessionSecret(value) &&
    value.trim() === value &&
    !/[\r\n\u0000]/.test(value)
  );
}

function requireOtpSecret(value, name = 'OTP_SECRET') {
  if (!isValidOtpSecret(value)) {
    invalidEnvironment(name, `must contain at least 32 secure characters and not be a known placeholder`);
  }
  return value;
}

function validateInjectedOtpSecret(value) {
  if (!isValidOtpSecret(value)) invalidEnvironment('OTP_SECRET');
  return value;
}

function createProductionEmailOtpDependencies(environment = process.env, injected = {}) {
  if (injected === null || typeof injected !== 'object' || Array.isArray(injected)) throw new TypeError('Injected Email OTP dependencies must be an object');

  let otpSecret = injected.otpSecret;
  if (otpSecret === undefined) {
    otpSecret = requireOtpSecret(requireEnvironmentValue(environment, 'OTP_SECRET'));
  } else {
    otpSecret = validateInjectedOtpSecret(otpSecret);
  }

  let otpStore = injected.otpStore;
  if (otpStore === undefined) {
    otpStore = createMongoOtpStore({ OTPToken: injected.OTPToken === undefined ? OTPToken : injected.OTPToken });
  } else if (otpStore === null || typeof otpStore !== 'object' || typeof otpStore.save !== 'function') {
    throw new TypeError('Injected OTP store must have a save() function');
  }

  let emailOtpService = injected.emailOtpService;
  if (emailOtpService === undefined) {
    let emailDelivery = injected.emailDelivery;
    if (emailDelivery === undefined) {
      let transport = injected.transport;
      if (transport === undefined) {
        let oauth2Client = injected.oauth2Client;
        const transportOptions = {
          ...(oauth2Client === undefined ? {
            clientId: requireCredentialEnvironment(environment, 'GOOGLE_OAUTH_CLIENT_ID'),
            clientSecret: requireCredentialEnvironment(environment, 'GOOGLE_OAUTH_CLIENT_SECRET'),
            refreshToken: requireCredentialEnvironment(environment, 'GOOGLE_OAUTH_REFRESH_TOKEN')
          } : { oauth2Client }),
          ...(injected.fetchImpl === undefined ? {} : { fetchImpl: injected.fetchImpl })
        };
        transport = createGmailApiTransport(transportOptions);
      } else if (transport === null || typeof transport !== 'object' || typeof transport.send !== 'function') {
        throw new TypeError('Injected transport must have a send() function');
      }

      const from = requireEnvironmentValue(environment, 'EMAIL_FROM').trim();

      try {
        emailDelivery = createEmailDelivery({ transport, from });
      } catch {
        invalidEnvironment('EMAIL_FROM', 'required and must contain a valid sender email address');
      }
    } else if (emailDelivery === null || typeof emailDelivery !== 'object' || typeof emailDelivery.sendEmail !== 'function') {
      throw new TypeError('Injected email delivery must have a sendEmail() function');
    }

    emailOtpService = createEmailOtpService({ otpStore, emailDelivery, otpSecret });
  } else if (emailOtpService === null || typeof emailOtpService !== 'object' || typeof emailOtpService.requestOtp !== 'function') {
    throw new TypeError('Injected Email OTP service must have a requestOtp() function');
  }

  return { emailOtpService, otpStore, otpSecret };
}

module.exports = {
  createProductionEmailOtpDependencies,
  requireOtpSecret,
  requireEnvironmentValue,
  requireCredentialEnvironment,
  REQUIRED_ENVIRONMENT
};
