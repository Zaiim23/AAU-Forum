'use strict';

const ORIGIN_REJECTED_MESSAGE = 'Cross-origin request rejected.';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HTTP_PROTOCOLS = new Set(['http', 'https']);

function readHeader(req, name) {
  try {
    if (typeof req?.get === 'function') return req.get(name);
    return req?.headers?.[name.toLowerCase()];
  } catch { return undefined; }
}

function validTextUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return null;
  let trimmed = value;
  if (trimmed.toLowerCase() === 'null') return null;
  if (/[\u0000-\u001F\u007F\\]/.test(trimmed)) return null;
  return trimmed;
}

function canonicalOrigin(value, { referer = false } = {}) {
  let trimmed = validTextUrl(value);
  if (!trimmed) return null;

  let url;
  try { url = new URL(trimmed); }
  catch { return null; }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;

  if (!referer) {
    if (url.pathname !== '/' || url.search || url.hash) return null;
    // Origin is a serialized origin, not an arbitrary URL. Accept no path,
    // query, fragment, userinfo, or leading/trailing whitespace.
    if (trimmed !== url.origin) return null;
  }

  return url.origin;
}

function requestProtocol(req, trustProxy = false) {
  if (typeof req?.protocol === 'string') {
    const protocol = req.protocol.trim().toLowerCase();
    return HTTP_PROTOCOLS.has(protocol) ? protocol : null;
  }
  if (req?.secure === true || req?.socket?.encrypted === true) return 'https';

  if (trustProxy) {
    const forwardedProto = readHeader(req, 'x-forwarded-proto');
    if (typeof forwardedProto === 'string') {
      const protocol = forwardedProto.split(',')[0].trim().toLowerCase();
      if (HTTP_PROTOCOLS.has(protocol)) return protocol;
    }
  }

  return 'http';
}

function trustedRequestOrigin(req, { trustProxy = false } = {}) {
  const rawHost = readHeader(req, 'host');
  if (typeof rawHost !== 'string' || rawHost.trim().length === 0) return null;

  const host = rawHost.trim();
  if (/[\s\u0000-\u001F\u007F\\/?#@,]/.test(host)) return null;

  const protocol = requestProtocol(req, trustProxy);
  if (!protocol) return null;

  try {
    const url = new URL(`${protocol}://${host}`);
    if (url.username || url.password) return null;
    return url.origin;
  } catch { return null; }
}

function isRequestOriginAllowed(req, { trustProxy = false } = {}) {
  const originHeader = readHeader(req, 'origin');

  if (originHeader === undefined) {
    const referer = readHeader(req, 'referer');
    if (referer === undefined) return true; // Existing CSRF remains the primary protection.
    if (referer === null) return false;

    const trustedOrigin = trustedRequestOrigin(req, { trustProxy });
    if (!trustedOrigin) return false;
    const refererOrigin = canonicalOrigin(referer, { referer: true });
    return refererOrigin !== null && refererOrigin === trustedOrigin;
  }

  if (originHeader === null) return false;
  const trustedOrigin = trustedRequestOrigin(req, { trustProxy });
  if (!trustedOrigin) return false;
  const suppliedOrigin = canonicalOrigin(originHeader);
  return suppliedOrigin !== null && suppliedOrigin === trustedOrigin;
}

function requestTrustsProxy(req) {
  try { return req?.app?.get('trust proxy') === 1; }
  catch { return false; }
}

function originSecurity(req, res, next) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (SAFE_METHODS.has(method)) return next();
  if (isRequestOriginAllowed(req, { trustProxy: requestTrustsProxy(req) })) return next();

  return res.status(403).send(ORIGIN_REJECTED_MESSAGE);
}

function socketIoAllowRequest(req, callback, { trustProxy = requestTrustsProxy(req) } = {}) {
  let allowed = false;
  try { allowed = isRequestOriginAllowed(req, { trustProxy }); }
  catch { allowed = false; }
  callback(null, allowed);
}

module.exports = {
  ORIGIN_REJECTED_MESSAGE,
  SAFE_METHODS,
  canonicalOrigin,
  trustedRequestOrigin,
  isRequestOriginAllowed,
  originSecurity,
  socketIoAllowRequest,
  requestTrustsProxy
};
