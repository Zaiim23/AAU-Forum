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

const registrationRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: REGISTRATION_WINDOW_MS,
  keyGenerator: req => `registration-ip:${defaultKeyGenerator(req)}`
});

const otpRequestRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: OTP_REQUEST_WINDOW_MS,
  keyGenerator: req => `email-otp-request-ip:${defaultKeyGenerator(req)}`
});

const otpVerificationIpRateLimiter = createRateLimiter({
  limit: 10,
  windowMs: OTP_VERIFICATION_WINDOW_MS,
  keyGenerator: req => `email-otp-verify-ip:${defaultKeyGenerator(req)}`
});

const otpVerificationAccountRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: OTP_VERIFICATION_WINDOW_MS,
  keyGenerator: req => {
    const body = req.body;
    const email = body && typeof body === 'object' && !Array.isArray(body) && typeof body.email === 'string'
      ? body.email.trim().toLowerCase()
      : '';
    return `email-otp-verify-account:${defaultKeyGenerator(req)}|${normalizeRateLimitKey(email)}`;
  }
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

router.post('/email-otp/request', otpRequestRateLimiter.middleware, async (req, res) => {
  const emailOtpService = req.app.get('emailOtpService');
  if (!emailOtpService || typeof emailOtpService.requestOtp !== 'function') {
    return res.status(503).json({ ok: false, message: 'Unable to request a login code. Please try again later.' });
  }

  return createEmailOtpController({ emailOtpService })(req, res);
});
router.post('/email-otp/verify',
  otpVerificationIpRateLimiter.middleware,
  otpVerificationAccountRateLimiter.middleware,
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
router.post('/register', registrationRateLimiter.middleware, noteController.createUser);
router.post('/settings/update', requireLogin, noteController.updateSettings);
router.post('/addTP', requireLogin, noteController.createTPost);
router.post('/addComment', requireLogin, noteController.addComment);
router.post('/deleteComment', requireLogin, noteController.deleteComment);
router.post('/delete/:id', requireLogin, noteController.deleteNote);
router.post('/addPoll', requireLogin, noteController.addPoll);
router.post('/votePoll/:id', requireLogin, noteController.votePoll);
router.post('/Messages/sendMessage', requireLogin, noteController.sendMessages);
router.post('/createConversation', requireLogin, noteController.createConversation);
router.post('/createEvent', requireLogin, imageUpload('picture'), noteController.createEvent);
router.post('/attendEvent/:id', requireLogin, noteController.attendEvent);
router.post('/deleteEvent/:id', requireLogin, noteController.deleteEvent);
router.post('/deletePoll/:id', requireLogin, noteController.deletePoll);

function resetAuthRateLimiters() {
  registrationRateLimiter.reset();
  otpRequestRateLimiter.reset();
  otpVerificationIpRateLimiter.reset();
  otpVerificationAccountRateLimiter.reset();
}

module.exports = router;
module.exports.resetAuthRateLimiters = resetAuthRateLimiters;
