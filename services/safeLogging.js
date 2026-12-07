'use strict';

const REDACTED = '[REDACTED]';
const MAX_MESSAGE_LENGTH = 2000;
const MAX_STACK_LENGTH = 8000;

// Keys are intentionally conservative. Logging must not rely on callers to
// pre-redact arbitrary library errors, which often embed request/session data.
const SENSITIVE_KEY = String.raw`(?:password|passwd|pass|secret|secret[_-]?key|session[_-]?secret|token|authorization|auth|api[_-]?key|access[_-]?token|refresh[_-]?token|csrf|csrf[_-]?token|x-csrf-token|_csrf|otp(?:[_-]?(?:code|hash|secret|value))?|code|session|session[_-]?id|sessionID|sessionId|sid|cookie|set-cookie|email(?:normalized)?|emailNormalized|username|user[_-]?id|_id|mongodb[_-]?uri|connection[_-]?string)`;
const SENSITIVE_KEY_VALUE_REGEX = new RegExp(
  String.raw`("(?:${SENSITIVE_KEY})"|'(?:${SENSITIVE_KEY})'|\b(?:${SENSITIVE_KEY})\b)(\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)`,
  'gi'
);
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const MONGO_URI_REGEX = /\bmongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi;
const SIGNED_SESSION_REGEX = /\b(?:s%3A|s:)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\b/gi;
const HEX_32_BYTE_REGEX = /\b[a-f0-9]{64}\b/gi;
const SIX_DIGIT_OTP_REGEX = /\b\d{6}\b/g;
const COOKIE_HEADER_REGEX = /\b(cookie|set-cookie)(\s*[:=]\s*)[^\r\n]*/gi;

function readProperty(value, property) {
  try { return value?.[property]; }
  catch { return undefined; }
}

function stringify(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  try { return String(value); }
  catch { return fallback; }
}

function truncate(value, maxLength) {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function redactSensitive(value) {
  let text = stringify(value);
  if (!text) return '';

  text = text.replace(COOKIE_HEADER_REGEX, `$1$2${REDACTED}`);
  text = text.replace(SENSITIVE_KEY_VALUE_REGEX, `$1$2${REDACTED}`);
  text = text.replace(MONGO_URI_REGEX, REDACTED);
  text = text.replace(SIGNED_SESSION_REGEX, REDACTED);
  text = text.replace(EMAIL_REGEX, REDACTED);
  text = text.replace(HEX_32_BYTE_REGEX, REDACTED);
  text = text.replace(SIX_DIGIT_OTP_REGEX, REDACTED);
  return text;
}

function safeScalar(value, maxLength = 500) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  return truncate(redactSensitive(stringify(value)), maxLength);
}

function safeErrorDetails(error) {
  const objectError = error !== null && (typeof error === 'object' || typeof error === 'function');
  const name = objectError ? readProperty(error, 'name') : null;
  const message = objectError ? readProperty(error, 'message') : error;
  const stack = objectError ? readProperty(error, 'stack') : null;
  const code = objectError ? readProperty(error, 'code') : null;
  const type = objectError ? readProperty(error, 'type') : null;
  const status = objectError ? readProperty(error, 'status') : null;
  const statusCode = objectError ? readProperty(error, 'statusCode') : null;

  return {
    name: safeScalar(name || (objectError ? 'Error' : 'Error')) || 'Error',
    message: truncate(redactSensitive(stringify(message, 'Unknown error')), MAX_MESSAGE_LENGTH) || 'Unknown error',
    code: safeScalar(code),
    type: safeScalar(type),
    status: safeScalar(status ?? statusCode),
    stack: stack ? truncate(redactSensitive(stringify(stack)), MAX_STACK_LENGTH) : undefined
  };
}

function logSafeError(event, error) {
  try {
    const safeEvent = truncate(redactSensitive(stringify(event, 'Server error')), 200) || 'Server error';
    console.error(safeEvent, safeErrorDetails(error));
  } catch { /* Logging failure must not create a secondary security-sensitive failure. */ }
}

module.exports = { logSafeError, redactSensitive, safeErrorDetails, REDACTED };
