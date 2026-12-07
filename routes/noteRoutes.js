const express = require('express');
const noteController = require('../controllers/noteController');
const { createEmailOtpController } = require('../controllers/emailOtpController');
const { createEmailOtpVerificationController } = require('../controllers/emailOtpVerificationController');
const { requireLogin } = require('../middleware/auth');
const { createRateLimiter, defaultKeyGenerator, normalizeRateLimitKey } = require('../services/rateLimitService');
const { secureImageUpload } = require('../services/secureImageUpload');

const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const OTP_REQUEST_WINDOW_MS = 15 * 60 * 1000;
const OTP_VERIFICATION_WINDOW_MS = 15 * 60 * 1000;
const AUTHENTICATED_WRITE_WINDOW_MS = 5 * 60 * 1000;
const COMMENT_WINDOW_MS = 5 * 60 * 1000;
const EVENT_CREATION_WINDOW_MS = 60 * 60 * 1000;

function requestEmail(req) {
  const body = req?.body;
  return body !== null && typeof body === 'object' && !Array.isArray(body) && typeof body.email === 'string'
    ? body.email.trim().toLowerCase()
    : '';
}

function requestActorKey(req) {
  const id = req?.user?._id;
  if (id !== null && id !== undefined) {
    try {
      const value = id.toString().trim();
      if (value) return `user:${value}`;
    } catch { /* fall back to client IP for malformed injected identity */ }
  }
  return `ip:${defaultKeyGenerator(req)}`;
}

function namespacedEmailKey(namespace, req) {
  return `${namespace}:${normalizeRateLimitKey(requestEmail(req))}`;
}

const registrationRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: REGISTRATION_WINDOW_MS,
  keyGenerator: req => `registration-ip:${defaultKeyGenerator(req)}`
});

const registrationEmailRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: REGISTRATION_WINDOW_MS,
  keyGenerator: req => namespacedEmailKey('registration-email', req)
});

const otpRequestRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: OTP_REQUEST_WINDOW_MS,
  keyGenerator: req => `email-otp-request-ip:${defaultKeyGenerator(req)}`
});

const otpRequestEmailRateLimiter = createRateLimiter({
  limit: 3,
  windowMs: OTP_REQUEST_WINDOW_MS,
  keyGenerator: req => namespacedEmailKey('email-otp-request-email', req)
});

const otpVerificationIpRateLimiter = createRateLimiter({
  limit: 10,
  windowMs: OTP_VERIFICATION_WINDOW_MS,
  keyGenerator: req => `email-otp-verify-ip:${defaultKeyGenerator(req)}`
});

const otpVerificationEmailRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: OTP_VERIFICATION_WINDOW_MS,
  keyGenerator: req => namespacedEmailKey('email-otp-verify-email', req)
});

const otpVerificationAccountRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: OTP_VERIFICATION_WINDOW_MS,
  keyGenerator: req => `email-otp-verify-account:${defaultKeyGenerator(req)}|${normalizeRateLimitKey(requestEmail(req))}`
});

const commentRateLimiter = createRateLimiter({
  limit: 30,
  windowMs: COMMENT_WINDOW_MS,
  keyGenerator: req => `comment:${requestActorKey(req)}`
});

const authenticatedWriteRateLimiter = createRateLimiter({
  limit: 60,
  windowMs: AUTHENTICATED_WRITE_WINDOW_MS,
  keyGenerator: req => `authenticated-write:${requestActorKey(req)}`
});

const eventCreationRateLimiter = createRateLimiter({
  limit: 10,
  windowMs: EVENT_CREATION_WINDOW_MS,
  keyGenerator: req => `event-creation:${requestActorKey(req)}`
});

const router = express.Router();
// Secure shared upload pipeline: actual raster signature + structure, claimed
// type/extension checks, server-generated random name, safe extension, atomic
// create, and no disk output before validation.
const imageUpload = fieldName => secureImageUpload(fieldName);

router.get('/', noteController.getHome);
router.get('/MyPosts', requireLogin, noteController.getMyPosts);
router.get('/post/:id', noteController.getSinglePost);
router.get('/login', noteController.showLogin);
router.get('/register', noteController.showRegister);
router.get('/createPost', noteController.showCreatePost);
router.get('/Messages', requireLogin, noteController.messagesPage);
router.get('/Messages/:conversationId', requireLogin, noteController.getMessages);
router.get('/Events', noteController.getEvents);
router.get('/Events/:id', noteController.getSingleEvent);
router.get('/createEvent', noteController.showCreateEvent);
router.get('/Polls', noteController.getPolls);
router.get('/Polls/addPoll', noteController.showCreatePoll);
router.get('/settings', requireLogin, noteController.settingsPage);
router.get('/profile/:id', noteController.getProfile);
router.post('/logout', noteController.logout);

router.post('/email-otp/request', otpRequestRateLimiter.jsonMiddleware, otpRequestEmailRateLimiter.jsonMiddleware, async (req, res) => {
  const emailOtpService = req.app.get('emailOtpService');
  if (!emailOtpService || typeof emailOtpService.requestOtp !== 'function') {
    return res.status(503).json({ ok: false, message: 'Unable to request a login code. Please try again later.' });
  }

  return createEmailOtpController({ emailOtpService })(req, res);
});
router.post('/email-otp/verify',
  otpVerificationIpRateLimiter.jsonMiddleware,
  otpVerificationEmailRateLimiter.jsonMiddleware,
  otpVerificationAccountRateLimiter.jsonMiddleware,
  async (req, res) => {
    try {
      return await createEmailOtpVerificationController({
        userModel: req.app.get('userModel'),
        otpStore: req.app.get('otpStore'),
        otpSecret: req.app.get('otpSecret'),
        establishAuthenticatedSession: req.app.get('establishAuthenticatedSession')
      })(req, res);
    } catch {
      // Missing/invalid injected dependencies and unexpected failures remain generic.
      return res.status(503).json({ ok: false, message: 'Unable to verify login code. Please try again later.' });
    }
  }
);
router.post('/register', registrationRateLimiter.middleware, registrationEmailRateLimiter.middleware, noteController.createUser);
router.post('/settings/update', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.updateSettings);
router.post('/addTP', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.createTPost);
router.post('/addComment', requireLogin, commentRateLimiter.middleware, noteController.addComment);
router.post('/deleteComment', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.deleteComment);
router.post('/delete/:id', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.deleteNote);
router.post('/addPoll', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.addPoll);
router.post('/votePoll/:id', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.votePoll);
router.post('/Messages/sendMessage', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.sendMessages);
router.post('/createConversation', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.createConversation);
router.post('/createEvent', requireLogin, eventCreationRateLimiter.middleware, imageUpload('picture'), noteController.createEvent);
router.post('/attendEvent/:id', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.attendEvent);
router.post('/deleteEvent/:id', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.deleteEvent);
router.post('/deletePoll/:id', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.deletePoll);

function resetAuthRateLimiters() {
  registrationRateLimiter.reset();
  registrationEmailRateLimiter.reset();
  otpRequestRateLimiter.reset();
  otpRequestEmailRateLimiter.reset();
  otpVerificationIpRateLimiter.reset();
  otpVerificationEmailRateLimiter.reset();
  otpVerificationAccountRateLimiter.reset();
  commentRateLimiter.reset();
  authenticatedWriteRateLimiter.reset();
  eventCreationRateLimiter.reset();
}

module.exports = router;
module.exports.resetAuthRateLimiters = resetAuthRateLimiters;
