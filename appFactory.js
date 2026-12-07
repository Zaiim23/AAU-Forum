const path = require('path');
const express = require('express');
const noteRoutes = require('./routes/noteRoutes');
const { exposeSessionUser } = require('./middleware/auth');
const { csrfProtection } = require('./middleware/csrf');
const { httpSecurity } = require('./middleware/httpSecurity');
const { originSecurity } = require('./middleware/originSecurity');
const { establishAuthenticatedSession } = require('./services/sessionService');
const { dbUser } = require('./models/noteModel');
const { safeLocalUrl, safeImageUrl, safeProfileHref } = require('./public/js/safeNavigation');
const { safeUploadsStatic } = require('./services/secureImageUpload');
const { logSafeError } = require('./services/safeLogging');

function renderSafeError(res, status, message, originalError, event) {
  const eventName = event || 'Unable to render safe error response';

  if (res.headersSent) {
    logSafeError(eventName, originalError);
    try { res.end(); } catch { /* No safe response can be sent. */ }
    return undefined;
  }

  function sendSafeFallback() {
    if (res.headersSent) {
      try { res.end(); } catch { /* No safe response can be sent. */ }
      return;
    }
    try { res.type('text/plain').send(message); }
    catch (fallbackError) {
      logSafeError('Unable to send safe error fallback', fallbackError);
      try { res.end(); } catch { /* Connection cleanup is handled by Express. */ }
    }
  }

  function handleRenderFailure(renderError) {
    logSafeError(eventName, renderError);
    sendSafeFallback();
  }

  try {
    return res.status(status).render('error', { error: message }, (renderError, rendered) => {
      if (!renderError) {
        try { res.send(rendered); }
        catch (fallbackError) { handleRenderFailure(fallbackError); }
        return;
      }
      handleRenderFailure(renderError);
    });
  } catch (renderError) {
    handleRenderFailure(renderError);
    return undefined;
  }
}

function readErrorProperty(error, property) {
  try { return error?.[property]; }
  catch { return undefined; }
}

function createApp({
  sessionMiddleware,
  notificationCounts = new Map(),
  notifications = new Map(),
  emailOtpService,
  userModel = dbUser,
  otpStore,
  otpSecret
} = {}) {
  if (typeof sessionMiddleware !== 'function') {
    throw new TypeError('sessionMiddleware must be a function');
  }

  const app = express();

  // Render places one trusted reverse proxy in front of the app. Never infer
  // proxy trust from arbitrary X-Forwarded-For headers in other deployments.
  if (process.env.NODE_ENV === 'production' && process.env.RENDER === 'true') app.set('trust proxy', 1);

  // Browser-facing responses receive an enforced policy; CSP nonces are unique per response.
  app.use(httpSecurity);
  // Reject browser-supplied cross-origin state changes before body processing; CSRF still applies when Origin/Referer are absent.
  app.use(originSecurity);

  if (
    emailOtpService !== undefined &&
    (
      emailOtpService === null ||
      typeof emailOtpService !== 'object' ||
      Array.isArray(emailOtpService) ||
      typeof emailOtpService.requestOtp !== 'function'
    )
  ) {
    throw new TypeError('emailOtpService must have a requestOtp() function');
  }

  app.set('io', null);
  app.set('emailOtpService', emailOtpService || null);
  app.set('userModel', userModel);
  app.set('otpStore', otpStore || null);
  app.set('otpSecret', typeof otpSecret === 'string' && otpSecret.trim().length > 0 ? otpSecret : null);
  app.set('establishAuthenticatedSession', establishAuthenticatedSession);
  app.set('notificationCounts', notificationCounts);
  app.set('notifications', notifications);
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.locals.safeLocalUrl = safeLocalUrl;
  app.locals.safeImageUrl = safeImageUrl;
  app.locals.safeProfileHref = safeProfileHref;
  app.use(express.urlencoded({
    extended: true,
    limit: '100kb',
    parameterLimit: 100,
    depth: 4
  }));
  app.use(express.json({ limit: '100kb', strict: true }));
  app.use(sessionMiddleware);
  app.use(exposeSessionUser);
  // CSRF runs before authenticated route middleware and before any Multer file upload handling.
  app.use(csrfProtection);
  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/uploads', safeUploadsStatic(path.join(__dirname, 'uploads')));
  app.use('/', noteRoutes);

  app.use((error, req, res, next) => {
    // Body-parser rejection can happen before session rendering locals are initialized.
    res.locals = res.locals || {};
    res.locals.currentUser = res.locals.currentUser || null;
    res.locals.notifications = res.locals.notifications || [];
    res.locals.notificationCount = res.locals.notificationCount || 0;

    if (error && (readErrorProperty(error, 'type') === 'entity.too.large' || readErrorProperty(error, 'type') === 'parameters.too.many')) {
      return renderSafeError(res, 413, 'Request body is too large.', error, 'Unable to render request-too-large response');
    }
    if (error && readErrorProperty(error, 'code') === 'LIMIT_FILE_SIZE') {
      return renderSafeError(res, 400, 'Image file is too large.', error, 'Unable to render image-size response');
    }
    if (
      error && (
        readErrorProperty(error, 'type') === 'entity.parse.failed' ||
        readErrorProperty(error, 'type') === 'request.aborted' ||
        readErrorProperty(error, 'type') === 'querystring.parse.rangeError' ||
        readErrorProperty(error, 'type') === 'request.size.invalid' ||
        readErrorProperty(error, 'code') === 'ECONNRESET'
      )
    ) {
      return renderSafeError(res, 400, 'Malformed or aborted request.', error, 'Unable to render malformed-request response');
    }
    if (
      error && (
        readErrorProperty(error, 'code') === 'INVALID_IMAGE_UPLOAD' ||
        readErrorProperty(error, 'name') === 'MulterError' ||
        readErrorProperty(error, 'message') === 'Only image files are allowed'
      )
    ) {
      return renderSafeError(res, 400, 'Only image files are allowed', error, 'Unable to render upload rejection');
    }
    logSafeError('Unhandled application error', error);
    return renderSafeError(res, 500, 'Something went wrong. Please try again.', error, 'Unable to render safe error response');
  });

  return app;
}

module.exports = { createApp };
