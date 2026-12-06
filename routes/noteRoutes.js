const path = require('path');
const express = require('express');
const multer = require('multer');
const noteController = require('../controllers/noteController');
const { createEmailOtpController } = require('../controllers/emailOtpController');
const { createEmailOtpVerificationController } = require('../controllers/emailOtpVerificationController');
const { requireLogin } = require('../middleware/auth');
const { createRateLimiter, defaultKeyGenerator, normalizeRateLimitKey } = require('../services/rateLimitService');

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const OTP_REQUEST_WINDOW_MS = 15 * 60 * 1000;
const OTP_VERIFICATION_WINDOW_MS = 15 * 60 * 1000;

const loginIpRateLimiter = createRateLimiter({
  limit: 10,
  windowMs: LOGIN_WINDOW_MS,
  keyGenerator: req => `login-ip:${defaultKeyGenerator(req)}`
});

const loginAccountRateLimiter = createRateLimiter({
  limit: 5,
  windowMs: LOGIN_WINDOW_MS,
  keyGenerator: req => {
    const userid = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body.Userid : undefined;
    return `login-account:${defaultKeyGenerator(req)}|${normalizeRateLimitKey(userid)}`;
  }
});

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
const storage = multer.diskStorage({
  destination: path.join(__dirname, '..', 'uploads'),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`)
});
const imageUpload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (!allowed.includes(file.mimetype)) return cb(new Error('Only image files are allowed'));
    cb(null, true);
  }
});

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

router.post('/login', loginIpRateLimiter.middleware, loginAccountRateLimiter.middleware, noteController.logIn);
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
router.post('/register', registrationRateLimiter.middleware, imageUpload.single('profilePic'), noteController.createUser);
router.post('/adduser', registrationRateLimiter.middleware, imageUpload.single('profilePic'), noteController.createUser);
router.post('/settings/update', requireLogin, imageUpload.single('profilePic'), noteController.updateSettings);
router.post('/addTP', requireLogin, noteController.createTPost);
router.post('/addComment', requireLogin, noteController.addComment);
router.post('/deleteComment', requireLogin, noteController.deleteComment);
router.post('/delete/:id', requireLogin, noteController.deleteNote);
router.post('/addPoll', requireLogin, noteController.addPoll);
router.post('/votePoll/:id', requireLogin, noteController.votePoll);
router.post('/Messages/sendMessage', requireLogin, noteController.sendMessages);
router.post('/createConversation', requireLogin, noteController.createConversation);
router.post('/createEvent', requireLogin, imageUpload.single('picture'), noteController.createEvent);
router.post('/attendEvent/:id', requireLogin, noteController.attendEvent);
router.post('/deleteEvent/:id', requireLogin, noteController.deleteEvent);
router.post('/deletePoll/:id', requireLogin, noteController.deletePoll);

function resetAuthRateLimiters() {
  loginIpRateLimiter.reset();
  loginAccountRateLimiter.reset();
  registrationRateLimiter.reset();
  otpRequestRateLimiter.reset();
  otpVerificationIpRateLimiter.reset();
  otpVerificationAccountRateLimiter.reset();
}

module.exports = router;
module.exports.resetAuthRateLimiters = resetAuthRateLimiters;
