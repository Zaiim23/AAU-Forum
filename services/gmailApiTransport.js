'use strict';

const { randomBytes } = require('node:crypto');
const { OAuth2Client } = require('google-auth-library');

const GMAIL_SEND_ENDPOINT = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const INVALID_CONFIGURATION = 'INVALID_CONFIGURATION';
const INVALID_MESSAGE = 'INVALID_MESSAGE';
const API_REQUEST_FAILED = 'API_REQUEST_FAILED';
const DEFAULT_CONFIGURATION_MESSAGE = 'Gmail transport configuration is invalid';
const DEFAULT_MESSAGE_ERROR = 'Email message is invalid';
const API_FAILURE_MESSAGE = 'Gmail API message delivery failed';

const LOCAL_PART_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

class GmailApiTransportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GmailApiTransportError';
    this.code = code;
  }
}

function invalidConfiguration() {
  throw new GmailApiTransportError(INVALID_CONFIGURATION, DEFAULT_CONFIGURATION_MESSAGE);
}

function invalidMessage() {
  throw new GmailApiTransportError(INVALID_MESSAGE, DEFAULT_MESSAGE_ERROR);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function containsForbiddenHeaderCharacter(value) {
  return /[\r\n\u0000]/.test(value);
}

function isValidDomain(domain) {
  if (domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every(label => DOMAIN_LABEL_PATTERN.test(label));
}

function isValidEmailAddress(value) {
  if (!isNonEmptyString(value) || containsForbiddenHeaderCharacter(value)) return false;
  const trimmed = value.trim();
  if (trimmed.length > 254 || /\s/.test(trimmed)) return false;

  const parts = trimmed.split('@');
  if (parts.length !== 2) return false;

  const [local, domain] = parts;
  if (!local || local.length > 64 || !LOCAL_PART_PATTERN.test(local)) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return isValidDomain(domain);
}

function requireCredential(value) {
  if (!isNonEmptyString(value) || value.trim() !== value || /[\r\n\u0000\s]/.test(value)) invalidConfiguration();
  return value;
}

function encodeBase64(value) {
  return Buffer.from(value, 'utf8').toString('base64');
}

function encodeBase64Url(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function wrapBase64(value) {
  const lines = [];
  for (let offset = 0; offset < value.length; offset += 76) lines.push(value.slice(offset, offset + 76));
  return lines.join('\r\n');
}

// RFC 2047 UTF-8 encoded-words. Each word stays below the 75-octet
// recommendation and words are folded with CRLF + WSP. Unicode code points are
// kept intact while splitting, so decoded chunks reassemble valid UTF-8.
function encodeMimeHeaderValue(value) {
  const chunks = [];
  let current = '';
  let currentBytes = 0;

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (current && currentBytes + characterBytes > 45) {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += character;
    currentBytes += characterBytes;
  }
  if (current) chunks.push(current);
  if (chunks.length === 0) invalidMessage();

  return chunks
    .map(chunk => `=?UTF-8?B?${encodeBase64(chunk)}?=`)
    .join('\r\n ');
}

function validateHeader(value) {
  if (!isNonEmptyString(value) || containsForbiddenHeaderCharacter(value)) invalidMessage();
  return value;
}

function validateEmailHeader(value) {
  if (!isValidEmailAddress(value)) invalidMessage();
  return value.trim();
}

function normalizeBoundary() {
  return `aau-forum-${randomBytes(18).toString('hex')}`;
}

function validateMessage(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) invalidMessage();

  const to = validateEmailHeader(message.to);
  const from = validateEmailHeader(message.from);
  const subject = validateHeader(message.subject);
  if (!isNonEmptyString(message.text)) invalidMessage();

  let html;
  if (message.html !== undefined) {
    if (!isNonEmptyString(message.html)) invalidMessage();
    html = message.html;
  }

  let replyTo;
  if (message.replyTo !== undefined) {
    replyTo = validateEmailHeader(message.replyTo);
  }

  return { to, from, subject, text: message.text, html, replyTo };
}

function base64Body(value) {
  return wrapBase64(encodeBase64(value));
}

function buildMimeMessage(message, boundary = normalizeBoundary()) {
  const checked = validateMessage(message);
  if (
    typeof boundary !== 'string' ||
    boundary.length === 0 ||
    boundary.length > 70 ||
    !/^[A-Za-z0-9'()+_,\-./:=? ]+$/.test(boundary) ||
    /[\r\n]/.test(boundary)
  ) invalidMessage();

  const commonHeaders = [
    `From: ${checked.from}`,
    `To: ${checked.to}`,
    `Subject: ${encodeMimeHeaderValue(checked.subject)}`,
    ...(checked.replyTo ? [`Reply-To: ${checked.replyTo}`] : []),
    'MIME-Version: 1.0'
  ];

  let contentHeaders;
  let body;
  if (checked.html === undefined) {
    contentHeaders = [
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64'
    ];
    body = base64Body(checked.text);
  } else {
    contentHeaders = [`Content-Type: multipart/alternative; boundary="${boundary}"`];
    body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      base64Body(checked.text),
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      base64Body(checked.html),
      `--${boundary}--`
    ].join('\r\n');
  }

  return [...commonHeaders, ...contentHeaders, '', body].join('\r\n');
}

function createGmailApiTransport(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) invalidConfiguration();

  const {
    oauth2Client,
    clientId,
    clientSecret,
    refreshToken,
    fetchImpl,
    OAuth2ClientCtor = OAuth2Client
  } = options;

  if (oauth2Client !== undefined) {
    if (oauth2Client === null || typeof oauth2Client !== 'object' || typeof oauth2Client.getAccessToken !== 'function') invalidConfiguration();
  } else {
    requireCredential(clientId);
    requireCredential(clientSecret);
    requireCredential(refreshToken);
    if (typeof OAuth2ClientCtor !== 'function') invalidConfiguration();
  }

  const requestFetch = fetchImpl === undefined ? globalThis.fetch : fetchImpl;
  if (typeof requestFetch !== 'function') invalidConfiguration();

  let authClient = oauth2Client;
  if (authClient === undefined) {
    try {
      authClient = new OAuth2ClientCtor(clientId, clientSecret);
      authClient.setCredentials({ refresh_token: refreshToken });
    } catch {
      invalidConfiguration();
    }
  }

  async function send(message) {
    let raw;
    try {
      const mimeMessage = buildMimeMessage(message);
      raw = encodeBase64Url(mimeMessage);
    } catch (error) {
      if (error instanceof GmailApiTransportError) throw error;
      throw new GmailApiTransportError(INVALID_MESSAGE, DEFAULT_MESSAGE_ERROR);
    }

    try {
      const accessTokenResponse = await authClient.getAccessToken();
      const accessToken = typeof accessTokenResponse === 'string' ? accessTokenResponse : accessTokenResponse?.token;
      if (typeof accessToken !== 'string' || accessToken.length === 0) throw new Error();

      const response = await requestFetch(GMAIL_SEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ raw })
      });
      if (response?.ok !== true) throw new Error();
    } catch {
      throw new GmailApiTransportError(API_REQUEST_FAILED, API_FAILURE_MESSAGE);
    }
  }

  return { send };
}

module.exports = {
  createGmailApiTransport,
  buildMimeMessage,
  encodeBase64Url,
  encodeMimeHeaderValue,
  GmailApiTransportError,
  GMAIL_SEND_ENDPOINT,
  INVALID_CONFIGURATION,
  INVALID_MESSAGE,
  API_REQUEST_FAILED
};
