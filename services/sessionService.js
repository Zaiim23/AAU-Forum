'use strict';

const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const { generateCsrfToken, CSRF_SESSION_KEY } = require('./csrfService');

const SESSION_COOKIE_NAME = 'aau-forum.sid';
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_SECRET_MIN_LENGTH = 32;

const INSECURE_SESSION_SECRETS = new Set([
  'development-only-secret',
  'replace-this-with-a-long-random-value',
  'secret',
  'session-secret',
  'changeme',
  'change-me',
  'password',
  'test',
  'development',
  'not-set',
  'undefined',
  'null'
]);

function isProduction(environment = process.env) {
  return environment.NODE_ENV === 'production';
}

function isValidSessionSecret(value) {
  return (
    typeof value === 'string' &&
    value.trim().length >= SESSION_SECRET_MIN_LENGTH &&
    !INSECURE_SESSION_SECRETS.has(value.trim().toLowerCase())
  );
}

function getSessionSecret(environment = process.env, nodeEnv = environment.NODE_ENV) {
  const secret = environment.SESSION_SECRET;
  const production = nodeEnv === 'production';

  if (isValidSessionSecret(secret)) return secret;

  if (production) {
    throw new Error('SESSION_SECRET must be a non-empty secure string in production.');
  }

  // Development and test environments get an ephemeral random secret; no insecure hardcoded fallback is used.
  return randomBytes(32).toString('hex');
}

function sessionCookieOptions(secure = false) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure
  };
}

function sessionCookieClearOptions(secure = false) {
  return sessionCookieOptions(secure);
}

function callbackPromise(executor) {
  return new Promise((resolve, reject) => {
    executor(error => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function isSafeNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

const LEGACY_SESSION_MARKER = 'legacyAuth';
// TEMPORARY LEGACY COMPATIBILITY: remove when email OTP replaces UserID authentication.
const LEGACY_SESSION_COMPATIBILITY = true;

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isValidObjectId(value) {
  if (value === null || value === undefined) return false;
  try {
    // Strict authentication identity check: real ObjectId instance or exactly 24 hexadecimal string.
    return mongoose.isObjectIdOrHexString(value);
  } catch {
    return false;
  }
}

function normalizeObjectId(value) {
  return new mongoose.Types.ObjectId(value.toString()).toString();
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// New minimal OTP-authenticated sessions contain exactly _id and sessionVersion.
function isMinimalSessionUser(user) {
  if (user === null || typeof user !== 'object' || Array.isArray(user)) return false;
  const keys = Object.keys(user);
  return (
    keys.length === 2 &&
    hasOwn(user, '_id') &&
    hasOwn(user, 'sessionVersion') &&
    isValidObjectId(user._id) &&
    isSafeNonNegativeInteger(user.sessionVersion)
  );
}

// TEMPORARY LEGACY COMPATIBILITY: explicit marker plus the legacy UserID snapshot fields.
// A minimal session, even with extra properties, can never fall back to this path.
function isLegacySessionUser(session, user) {
  if (!LEGACY_SESSION_COMPATIBILITY) return false;
  if (session === null || typeof session !== 'object' || session[LEGACY_SESSION_MARKER] !== true) return false;
  if (user === null || typeof user !== 'object' || Array.isArray(user)) return false;
  if (isMinimalSessionUser(user)) return false;
  if (hasOwn(user, 'sessionVersion')) return false;
  if (!hasOwn(user, '_id') || !isValidObjectId(user._id)) return false;
  if (!isNonEmptyString(user.Userid)) return false;
  if (!isNonEmptyString(user.username)) return false;
  if (!isNonEmptyString(user.semester)) return false;
  return true;
}

async function establishAuthenticatedSession(session, { userId, sessionVersion }) {
  // Require a genuine ObjectId or exactly 24 hexadecimal characters; arbitrary objects are not accepted.
  if (!isValidObjectId(userId)) {
    throw new TypeError('A valid MongoDB ObjectId user _id is required.');
  }
  const normalizedUserId = normalizeObjectId(userId);

  if (!isSafeNonNegativeInteger(sessionVersion)) {
    throw new TypeError('A non-negative safe integer sessionVersion is required.');
  }

  // Validate the session object and required methods before beginning regeneration.
  if (session === null || typeof session !== 'object') {
    throw new TypeError('A session is required.');
  }
  if (typeof session.regenerate !== 'function') {
    throw new TypeError('A session with regenerate() is required.');
  }
  if (typeof session.save !== 'function') {
    throw new TypeError('A session with save() is required.');
  }

  await callbackPromise(callback => session.regenerate(callback));

  // express-session regeneration replaces req.session; always persist the regenerated session.
  const regeneratedSession = session.req?.session || session;

  // Only stable authentication identity is stored. The current user is always loaded freshly.
  regeneratedSession.user = {
    _id: normalizedUserId,
    sessionVersion
  };
  // Regeneration clears session data; install a fresh CSRF token and never reuse the old one.
  regeneratedSession[CSRF_SESSION_KEY] = generateCsrfToken();

  await callbackPromise(callback => regeneratedSession.save(callback));
}

function createLegacyUserSnapshot(user) {
  // Explicit whitelist only; never copy arbitrary Mongoose/internal/email/OTP fields.
  // Current application views need these legacy identity/profile fields; no timestamps are read from session.
  return {
    _id: normalizeObjectId(user._id),
    Userid: user.Userid,
    username: user.username,
    semester: user.semester,
    profilePic: user.profilePic ?? null,
    bio: user.bio ?? ''
  };
}

// TEMPORARY LEGACY COMPATIBILITY for the existing UserID routes.
// Do NOT use this for future OTP-authenticated sessions; use establishAuthenticatedSession().
async function establishLegacyAuthenticatedSession(session, user, { notificationCount } = {}) {
  // Validate the supplied user before touching or regenerating the session.
  if (user === null || typeof user !== 'object' || Array.isArray(user)) {
    throw new TypeError('A user object is required.');
  }
  if (!isValidObjectId(user._id)) {
    throw new TypeError('A valid, non-empty user _id is required.');
  }
  if (!isNonEmptyString(user.Userid)) {
    throw new TypeError('A non-empty Userid is required.');
  }
  if (!isNonEmptyString(user.username)) {
    throw new TypeError('A non-empty username is required.');
  }
  if (!isNonEmptyString(user.semester)) {
    throw new TypeError('A non-empty semester is required.');
  }
  if (notificationCount !== undefined && !isSafeNonNegativeInteger(notificationCount)) {
    throw new TypeError('A non-negative safe integer notificationCount is required.');
  }

  if (session === null || typeof session !== 'object') {
    throw new TypeError('A session is required.');
  }
  if (typeof session.regenerate !== 'function') {
    throw new TypeError('A session with regenerate() is required.');
  }
  if (typeof session.save !== 'function') {
    throw new TypeError('A session with save() is required.');
  }

  const snapshot = createLegacyUserSnapshot(user);

  // Regenerate the session ID before assigning any authenticated data.
  await callbackPromise(callback => session.regenerate(callback));

  // express-session regeneration replaces req.session; always persist the regenerated session.
  const regeneratedSession = session.req?.session || session;

  regeneratedSession.user = snapshot;
  regeneratedSession[LEGACY_SESSION_MARKER] = true;
  // Regeneration clears session data; install a fresh CSRF token and never reuse the old one.
  regeneratedSession[CSRF_SESSION_KEY] = generateCsrfToken();
  if (notificationCount !== undefined) regeneratedSession.notificationCount = notificationCount;

  // Explicitly persist the regenerated session and await completion.
  await callbackPromise(callback => regeneratedSession.save(callback));
}

async function destroySession(req, res, {
  cookieName = SESSION_COOKIE_NAME,
  secure = false
} = {}) {
  if (req === null || typeof req !== 'object') throw new TypeError('req is required.');
  if (res === null || typeof res !== 'object' || typeof res.clearCookie !== 'function') {
    throw new TypeError('A response with clearCookie() is required.');
  }

  try {
    if (typeof req.session?.destroy !== 'function') {
      throw new TypeError('A session with destroy() is required.');
    }

    await callbackPromise(callback => req.session.destroy(callback));
  } finally {
    res.clearCookie(cookieName, sessionCookieClearOptions(secure));
  }
}

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  SESSION_SECRET_MIN_LENGTH,
  isProduction,
  isValidSessionSecret,
  getSessionSecret,
  sessionCookieOptions,
  sessionCookieClearOptions,
  establishAuthenticatedSession,
  establishLegacyAuthenticatedSession,
  isMinimalSessionUser,
  isLegacySessionUser,
  LEGACY_SESSION_MARKER,
  LEGACY_SESSION_COMPATIBILITY,
  destroySession
};
