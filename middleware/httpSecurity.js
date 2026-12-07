'use strict';

const crypto = require('node:crypto');

const HSTS_VALUE = 'max-age=31536000; includeSubDomains';
const REFERRER_POLICY = 'no-referrer';
const PERMISSIONS_POLICY = [
  'accelerometer=()',
  'bluetooth=()',
  'camera=()',
  'display-capture=()',
  'fullscreen=()',
  'geolocation=()',
  'gyroscope=()',
  'magnetometer=()',
  'microphone=()',
  'midi=()',
  'payment=()',
  'picture-in-picture=()',
  'publickey-credentials-get=()',
  'serial=()',
  'usb=()'
].join(', ');

function generateCspNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function requestIsSecure(req) {
  if (req?.secure === true) return true;

  let forwardedProto;
  if (typeof req?.get === 'function') forwardedProto = req.get('x-forwarded-proto');
  else forwardedProto = req?.headers?.['x-forwarded-proto'];
  if (Array.isArray(forwardedProto)) forwardedProto = forwardedProto[0];
  if (typeof forwardedProto !== 'string') return false;
  return forwardedProto.split(',')[0].trim().toLowerCase() === 'https';
}

function websocketOrigin(req) {
  let host;
  if (typeof req?.get === 'function') host = req.get('host');
  else host = req?.headers?.host;
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) return null;
  if (/[\s\0;,'"\\/?#@]/.test(host)) return null;

  const scheme = requestIsSecure(req) ? 'wss' : 'ws';
  try {
    const url = new URL(`${scheme}://${host}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function contentSecurityPolicy(req, nonce) {
  const connectSources = ["'self'"];
  const socketOrigin = websocketOrigin(req);
  if (socketOrigin) connectSources.push(socketOrigin);

  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self'",
    "img-src 'self'",
    `connect-src ${connectSources.join(' ')}`,
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ');
}

function httpSecurity(req, res, next) {
  const nonce = generateCspNonce();
  res.locals = res.locals || {};
  res.locals.cspNonce = nonce;

  res.setHeader('Content-Security-Policy', contentSecurityPolicy(req, nonce));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', REFERRER_POLICY);
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);

  if (process.env.NODE_ENV === 'production' && requestIsSecure(req)) {
    res.setHeader('Strict-Transport-Security', HSTS_VALUE);
  }

  next();
}

module.exports = {
  httpSecurity,
  contentSecurityPolicy,
  generateCspNonce,
  requestIsSecure,
  websocketOrigin,
  HSTS_VALUE,
  PERMISSIONS_POLICY,
  REFERRER_POLICY
};
