'use strict';

const {
  CSRF_SESSION_KEY,
  CSRF_BODY_FIELD,
  CSRF_HEADER_NAME,
  generateCsrfToken,
  isValidCsrfToken,
  csrfTokensEqual
} = require('../services/csrfService');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function ensureCsrfToken(req) {
  const session = req.session;
  if (session === null || typeof session !== 'object') return null;

  if (!isValidCsrfToken(session[CSRF_SESSION_KEY])) {
    session[CSRF_SESSION_KEY] = generateCsrfToken();
  }
  return session[CSRF_SESSION_KEY];
}

function getSubmittedCsrfToken(req) {
  const headers = req.headers || {};
  const headerValue = headers['x-csrf-token'];
  if (headerValue !== undefined && headerValue !== null) return typeof headerValue === 'string' ? headerValue : null;

  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const bodyValue = body[CSRF_BODY_FIELD];
  return typeof bodyValue === 'string' ? bodyValue : null;
}

function setCsrfTokenLocal(req, res, fallback) {
  if (!res.locals) return;
  try {
    Object.defineProperty(res.locals, 'csrfToken', {
      configurable: true,
      enumerable: true,
      get() { return req.session?.[CSRF_SESSION_KEY] || fallback; },
      set(value) { fallback = value; }
    });
  } catch {
    res.locals.csrfToken = fallback;
  }
}

function csrfProtection(req, res, next) {
  const sessionToken = ensureCsrfToken(req);
  setCsrfTokenLocal(req, res, sessionToken || '');

  const method = String(req.method || 'GET').toUpperCase();
  if (SAFE_METHODS.has(method)) return next();

  const submittedToken = getSubmittedCsrfToken(req);
  if (!sessionToken || !csrfTokensEqual(sessionToken, submittedToken)) {
    return res.status(403).render('error', { error: 'Invalid or missing CSRF token.' });
  }

  return next();
}

module.exports = {
  SAFE_METHODS,
  CSRF_HEADER_NAME,
  csrfProtection,
  getSubmittedCsrfToken
};
