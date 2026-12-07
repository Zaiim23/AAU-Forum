const path = require('path');
const express = require('express');
const noteRoutes = require('./routes/noteRoutes');
const { exposeSessionUser } = require('./middleware/auth');
const { csrfProtection } = require('./middleware/csrf');
const { httpSecurity } = require('./middleware/httpSecurity');
const { establishAuthenticatedSession } = require('./services/sessionService');
const { dbUser } = require('./models/noteModel');
const { safeLocalUrl, safeImageUrl, safeProfileHref } = require('./public/js/safeNavigation');
const { safeUploadsStatic } = require('./services/secureImageUpload');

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

  // Browser-facing responses receive an enforced policy; CSP nonces are unique per response.
  app.use(httpSecurity);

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
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use(sessionMiddleware);
  app.use(exposeSessionUser);
  // CSRF runs before authenticated route middleware and before any Multer file upload handling.
  app.use(csrfProtection);
  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/uploads', safeUploadsStatic(path.join(__dirname, 'uploads')));
  app.use('/', noteRoutes);

  app.use((error, req, res, next) => {
    if (error && error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).render('error', { error: 'Image file is too large.' });
    }
    if (
      error && (
        error.code === 'INVALID_IMAGE_UPLOAD' ||
        error.name === 'MulterError' ||
        error.message === 'Only image files are allowed'
      )
    ) {
      return res.status(400).render('error', { error: 'Only image files are allowed' });
    }
    console.error(error);
    res.status(500).render('error', { error: 'Something went wrong. Please try again.' });
  });

  return app;
}

module.exports = { createApp };
