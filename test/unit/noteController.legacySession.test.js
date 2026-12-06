'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { logIn, createUser } = require('../../controllers/noteController');
const { dbUser } = require('../../models/noteModel');
const sessionService = require('../../services/sessionService');
const { createApp, createRequest } = require('../helpers/http');

const OBJECT_ID = new mongoose.Types.ObjectId().toString();

function makeUser(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(OBJECT_ID),
    Userid: 'student-42',
    username: 'Test User',
    semester: 'Student',
    bio: '',
    ...overrides
  };
}

function makeResponse(order) {
  return {
    locals: {},
    statusCode: 200,
    renderCalls: [],
    redirects: [],
    status(code) { this.statusCode = code; return this; },
    render(view, locals) { this.renderCalls.push({ view, locals }); return this; },
    redirect(url) { this.redirects.push(url); if (order) order.push('redirect'); return this; }
  };
}

function sessionSpy(order) {
  return {
    user: null,
    legacyAuth: false,
    notificationCount: 0,
    regenerate(callback) { if (order) order.push('regenerate'); callback(null); },
    save(callback) { if (order) order.push('save'); callback(null); }
  };
}

test('logIn uses hardened legacy session helper and redirects only after it completes', async t => {
  const user = makeUser();
  const findOne = t.mock.method(dbUser, 'findOne', async () => user);
  t.after(() => findOne.mock.restore());

  const order = [];
  const helper = t.mock.method(sessionService, 'establishLegacyAuthenticatedSession', async () => { order.push('helper'); });
  t.after(() => helper.mock.restore());

  const app = createApp({ notifications: new Map(), notificationCounts: new Map() });
  const session = sessionSpy(order);
  const req = createRequest({ session, app, body: { Userid: 'student-42' }, headers: {} });
  const res = makeResponse(order);

  await logIn(req, res);

  assert.equal(helper.mock.callCount(), 1);
  const [passedSession, passedUser, options] = helper.mock.calls[0].arguments;
  assert.equal(passedSession, session);
  assert.equal(passedUser, user);
  assert.deepEqual(options, { notificationCount: 0 });
  assert.deepEqual(order, ['helper', 'redirect']);
  assert.deepEqual(res.redirects, ['/']);
  assert.equal(req.user, user);
});

test('createUser registers email without session establishment and requests OTP after persistence', async t => {
  const user = makeUser();
  const exists = t.mock.method(dbUser, 'exists', async () => false);
  const create = t.mock.method(dbUser, 'create', async () => user);
  t.after(() => { exists.mock.restore(); create.mock.restore(); });

  const order = [];
  const helper = t.mock.method(sessionService, 'establishLegacyAuthenticatedSession', async () => { order.push('session'); });
  t.after(() => helper.mock.restore());
  const requestOtp = async email => { order.push(`otp:${email}`); };

  const app = createApp({ notifications: new Map(), notificationCounts: new Map() });
  app.set('emailOtpService', { requestOtp });
  const session = sessionSpy(order);
  const before = JSON.stringify(session);
  const req = createRequest({ session, app, body: { email: 'USER@Example.COM', username: 'Test User', semester: 'Student' }, headers: {} });
  const res = makeResponse(order);

  await createUser(req, res);

  assert.equal(helper.mock.callCount(), 0);
  assert.equal(order[0], 'otp:user@example.com');
  assert.equal(JSON.stringify(session), before);
  assert.equal(res.statusCode, 202);
  assert.ok(!order.includes('redirect')); // registration no longer redirects into an authenticated app session
});

test('logIn does not redirect and hides internal details when session establishment fails', async t => {
  const user = makeUser();
  const findOne = t.mock.method(dbUser, 'findOne', async () => user);
  t.after(() => findOne.mock.restore());

  const helper = t.mock.method(sessionService, 'establishLegacyAuthenticatedSession', async () => {
    throw new Error('secret session regeneration details');
  });
  t.after(() => helper.mock.restore());

  const app = createApp({ notifications: new Map(), notificationCounts: new Map() });
  const req = createRequest({ session: sessionSpy(), app, body: { Userid: 'student-42' }, headers: {} });
  const res = makeResponse();

  await logIn(req, res);

  assert.equal(res.redirects.length, 0);
  assert.equal(res.statusCode, 500);
  assert.equal(res.renderCalls[0].view, 'error');
  assert.ok(!JSON.stringify(res.renderCalls).includes('secret session regeneration details'));
});

test('createUser OTP delivery failure leaves account unverified and creates no session', async t => {
  const user = makeUser();
  const exists = t.mock.method(dbUser, 'exists', async () => false);
  const create = t.mock.method(dbUser, 'create', async () => user);
  t.after(() => { exists.mock.restore(); create.mock.restore(); });

  const helper = t.mock.method(sessionService, 'establishLegacyAuthenticatedSession', async () => { throw new Error('should not run'); });
  t.after(() => helper.mock.restore());

  const app = createApp({ notifications: new Map(), notificationCounts: new Map() });
  app.set('emailOtpService', { async requestOtp() { throw new Error('secret provider details'); } });
  const req = createRequest({ session: sessionSpy(), app, body: { email: 'user@example.com', username: 'Test User', semester: 'Student' }, headers: {} });
  const res = makeResponse();

  await createUser(req, res);

  assert.equal(res.redirects.length, 0);
  assert.equal(res.statusCode, 202);
  assert.equal(helper.mock.callCount(), 0);
  assert.ok(!JSON.stringify(res.renderCalls).includes('secret provider details'));
});
