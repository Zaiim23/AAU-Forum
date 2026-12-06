'use strict';

const DEFAULT_ERROR_MESSAGE = 'Email delivery failed';
const INVALID_CONFIGURATION = 'INVALID_CONFIGURATION';
const INVALID_MESSAGE = 'INVALID_MESSAGE';
const TRANSPORT_FAILED = 'TRANSPORT_FAILED';

class EmailDeliveryError extends Error {
  constructor(code, message = DEFAULT_ERROR_MESSAGE) {
    super(message);
    this.name = 'EmailDeliveryError';
    this.code = code;
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

const LOCAL_PART_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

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

function isValidTransport(transport) {
  return (
    transport !== null &&
    typeof transport === 'object' &&
    !Array.isArray(transport) &&
    typeof transport.send === 'function'
  );
}

function isPromiseLike(value) {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof value.then === 'function'
  );
}

function createEmailDelivery(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new EmailDeliveryError(INVALID_CONFIGURATION, 'Email delivery configuration is invalid');
  }

  const { transport, from } = options;

  if (!isValidTransport(transport)) {
    throw new EmailDeliveryError(INVALID_CONFIGURATION, 'Email delivery transport is invalid');
  }

  if (!isValidEmailAddress(from)) {
    throw new EmailDeliveryError(INVALID_CONFIGURATION, 'Email sender is invalid');
  }

  const configuredFrom = from.trim();

  async function sendEmail(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new EmailDeliveryError(INVALID_MESSAGE, 'Email message is invalid');
    }

    if (!isValidEmailAddress(message.to)) {
      throw new EmailDeliveryError(INVALID_MESSAGE, 'Email recipient is invalid');
    }

    if (!isNonEmptyString(message.subject) || /[\r\n]/.test(message.subject)) {
      throw new EmailDeliveryError(INVALID_MESSAGE, 'Email subject is invalid');
    }

    if (!isNonEmptyString(message.text)) {
      throw new EmailDeliveryError(INVALID_MESSAGE, 'Email text is invalid');
    }

    if (message.html !== undefined) {
      if (!isNonEmptyString(message.html)) {
        throw new EmailDeliveryError(INVALID_MESSAGE, 'Email HTML is invalid');
      }
    }

    if (message.replyTo !== undefined) {
      if (!isValidEmailAddress(message.replyTo)) {
        throw new EmailDeliveryError(INVALID_MESSAGE, 'Email reply-to is invalid');
      }
    }

    const transportMessage = {
      to: message.to.trim().toLowerCase(),
      from: configuredFrom,
      subject: message.subject,
      text: message.text
    };

    if (message.html !== undefined) {
      transportMessage.html = message.html;
    }

    if (message.replyTo !== undefined) {
      transportMessage.replyTo = message.replyTo.trim();
    }

    try {
      const result = transport.send(transportMessage);
      if (!isPromiseLike(result)) {
        throw new EmailDeliveryError(TRANSPORT_FAILED, DEFAULT_ERROR_MESSAGE);
      }
      await result;
    } catch {
      throw new EmailDeliveryError(TRANSPORT_FAILED, DEFAULT_ERROR_MESSAGE);
    }
  }

  return { sendEmail };
}

module.exports = {
  createEmailDelivery,
  EmailDeliveryError
};
