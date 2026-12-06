'use strict';

const mongoose = require('mongoose');
const { dbUser } = require('../models/noteModel');
const {
  isMinimalSessionUser,
  isLegacySessionUser
} = require('../services/sessionService');

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const time = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  const formattedDate = date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  return `${formattedDate}, ${time}`;
}

const SESSION_USER_RESOLUTION = '_sessionUserResolution';

function sessionUserKey(sessionUser) {
  return `${sessionUser._id.toString()}:${sessionUser.sessionVersion}`;
}

function isUsableCurrentUser(user, storedVersion) {
  if (!user) return false;
  const currentVersion = user.sessionVersion;
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) return false;
  if (currentVersion !== storedVersion) return false;
  if (user.emailVerified !== true) return false;
  return true;
}

async function resolveMinimalSessionUser(req, sessionUser) {
  if (!isMinimalSessionUser(sessionUser)) {
    return { key: null, user: null, error: null };
  }

  const userId = sessionUser._id.toString();
  if (!mongoose.isValidObjectId(userId)) {
    return { key: null, user: null, error: null };
  }

  const key = sessionUserKey(sessionUser);
  const cached = req[SESSION_USER_RESOLUTION];
  if (cached && cached.key === key) return cached;

  let resolution;
  try {
    const user = await dbUser.findById(userId);
    resolution = {
      key,
      user: isUsableCurrentUser(user, sessionUser.sessionVersion) ? user : null,
      error: null
    };
  } catch (error) {
    // Database/internal details are never exposed; preserve the result so requireLogin does not retry.
    resolution = { key, user: null, error };
  }

  req[SESSION_USER_RESOLUTION] = resolution;
  return resolution;
}

async function exposeSessionUser(req, res, next) {
  const sessionUser = req.session?.user || null;
  let currentUser = null;

  try {
    if (isMinimalSessionUser(sessionUser)) {
      const resolution = await resolveMinimalSessionUser(req, sessionUser);
      currentUser = resolution.user;
    } else if (isLegacySessionUser(req.session, sessionUser)) {
      currentUser = sessionUser;
    }
  } catch {
    // Authentication hydration must never expose internal details or turn public requests into errors.
    currentUser = null;
  }

  req.user = currentUser;
  res.locals.currentUser = currentUser;

  const userId = currentUser?._id?.toString();
  const notificationCounts = req.app.get('notificationCounts');
  const notifications = req.app.get('notifications');
  res.locals.notificationCount = userId
    ? (notificationCounts.get(userId) ?? req.session?.notificationCount ?? 0)
    : 0;
  res.locals.notifications = userId ? (notifications.get(userId) || []) : [];
  res.locals.formatDate = formatDate;
  next();
}

function rejectLogin(res, req, status = 401) {
  if (req) req.user = null;
  if (res.locals) res.locals.currentUser = null;
  res.status(status).render('login', { error: 'You must be logged in.' });
}

async function requireLogin(req, res, next) {
  const sessionUser = req.session?.user;

  if (isMinimalSessionUser(sessionUser)) {
    const resolution = await resolveMinimalSessionUser(req, sessionUser);
    if (resolution.error) {
      // Do not expose MongoDB or internal error details.
      req.user = null;
      if (res.locals) res.locals.currentUser = null;
      return res.status(500).render('error', { error: 'Unable to log in.' });
    }
    if (!resolution.user) return rejectLogin(res, req);

    req.user = resolution.user;
    res.locals.currentUser = resolution.user;
    return next();
  }

  // TEMPORARY LEGACY COMPATIBILITY: current non-OTP routes still populate req.session.user.
  // The new minimal session representation is always validated against MongoDB above.
  if (isLegacySessionUser(req.session, sessionUser)) {
    req.user = sessionUser;
    res.locals.currentUser = sessionUser;
    return next();
  }

  return rejectLogin(res, req);
}

module.exports = { exposeSessionUser, requireLogin, formatDate };
