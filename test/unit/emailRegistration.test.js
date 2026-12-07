'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const mongoose = require('mongoose');
const { createUser } = require('../../controllers/noteController');

const ID = new mongoose.Types.ObjectId('0123456789abcdef01234567').toString();

function response() {
  return {
    statusCode: 200,
    renderCalls: [],
    status(code) { this.statusCode = code; return this; },
    render(view, locals) { this.renderCalls.push({ view, locals }); return this; },
    redirect() { this.redirected = true; return this; }
  };
}

function app(userModel, emailOtpService, session) {
  return { get(name) { return { userModel, emailOtpService, notifications: new Map(), notificationCounts: new Map() }[name]; } };
}

async function renderRegistrationResponse(res) {
  const call = res.renderCalls.at(-1);
  assert.ok(call, 'registration renders a response');
  const locals = {
    csrfToken: 'a'.repeat(64),
    cspNonce: 'test-nonce',
    currentUser: null,
    notifications: [],
    notificationCount: 0,
    formatDate: () => '',
    safeLocalUrl: value => value || '#',
    safeImageUrl: value => value || '#',
    safeProfileHref: () => '#',
    form: {},
    ...call.locals
  };
  const rendered = await ejs.renderFile(path.join(__dirname, '../../views', `${call.view}.ejs`), locals);
  return { call, rendered };
}

test('email registration creates unverified user then requests OTP; no session changes', async () => {
  const order = [];
  const created = [];
  const otp = [];
  const userModel = {
    async exists() { return false; },
    async create(value) { order.push('create'); created.push(value); return { _id: ID, ...value }; }
  };
  const session = { csrfToken: 'keep', user: null, regenerate() { order.push('regenerate'); }, save() { order.push('save'); } };
  const before = JSON.stringify(session);
  const req = {
    body: { email: '  USER@Example.COM ', username: ' Name ', semester: ' Student ', Userid: 'bad', password: 'bad' },
    session,
    app: app(userModel, { async requestOtp(email) { order.push('otp'); otp.push(email); } }, session),
    headers: {}
  };
  const res = response();
  await createUser(req, res);
  assert.equal(res.statusCode, 202);
  assert.deepEqual(order, ['create', 'otp']);
  assert.deepEqual(otp, ['user@example.com']);
  assert.equal(created[0].emailNormalized, 'user@example.com');
  assert.equal(created[0].emailVerified, false);
  assert.equal(created[0].emailVerifiedAt, null);
  assert.equal(created[0].sessionVersion, 0);
  assert.equal(created[0].username, 'Name');
  assert.equal(created[0].semester, 'Student');
  assert.ok(!('Userid' in created[0]));
  assert.ok(!('password' in created[0]));
  assert.equal(JSON.stringify(session), before);
});

test('registration rejects invalid email/profile before persistence or OTP', async () => {
  let called = 0;
  const userModel = { async exists() { called++; }, async create() { called++; } };
  const service = { async requestOtp() { called++; } };
  for (const body of [{ email: 'bad', username: 'N', semester: 'S' }, { email: 'a@example.com', username: '', semester: 'S' }, { email: 'a@example.com', username: 'N', semester: '' }]) {
    const res = response();
    await createUser({ body, session: {}, app: app(userModel, service), headers: {} }, res);
    assert.equal(res.statusCode, 400);
  }
  assert.equal(called, 0);
});

test('duplicate email is generic, does not overwrite, and sends no extra OTP', async () => {
  let createCalled = 0;
  let otpCalled = 0;
  const userModel = { async exists() { return true; }, async create() { createCalled++; } };
  const res = response();
  await createUser({ body: { email: 'a@example.com', username: 'N', semester: 'S' }, session: {}, app: app(userModel, { async requestOtp() { otpCalled++; } }), headers: {} }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(createCalled, 0);
  assert.equal(otpCalled, 0);
});

test('database creation failure does not request OTP; OTP failure leaves created unverified user', async () => {
  let otpCalled = 0;
  const service = { async requestOtp() { otpCalled++; throw new Error('provider secret'); } };
  const failing = { async exists() { return false; }, async create() { throw new Error('db secret'); } };
  let res = response();
  await createUser({ body: { email: 'a@example.com', username: 'N', semester: 'S' }, session: {}, app: app(failing, service), headers: {} }, res);
  assert.equal(res.statusCode, 500);
  assert.equal(otpCalled, 0);

  const created = { _id: ID, emailVerified: false };
  const ok = { async exists() { return false; }, async create() { return created; } };
  res = response();
  await createUser({ body: { email: 'a@example.com', username: 'N', semester: 'S' }, session: {}, app: app(ok, service), headers: {} }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(otpCalled, 1);
  assert.equal(created.emailVerified, false);
  assert.ok(!JSON.stringify(res.renderCalls).includes('provider secret'));
});

test('existing + created + created-OTP-failed registration responses are indistinguishable; server logging remains sanitized', async t => {
  const serverLogs = [];
  t.mock.method(console, 'error', (...args) => serverLogs.push(args));
  const registrationBody = { email: 'a@example.com', username: 'N', semester: 'S' };
  const form = { email: 'a@example.com', username: 'N', semester: 'S' };

  async function scenario(userModel, emailOtpService) {
    const res = response();
    await createUser({ body: registrationBody, session: {}, app: app(userModel, emailOtpService), headers: {} }, res);
    return res;
  }

  const existing = await scenario({ async exists() { return true; }, async create() { throw new Error('not called'); } }, { async requestOtp() { throw new Error('not called'); } });
  const createdWithOtpSent = await scenario(
    { async exists() { return false; }, async create() { return { _id: ID }; } },
    { async requestOtp() { return; } }
  );
  const providerFailureSecret = 'provider secret + OTP 123456 + Mongo details + session secret';
  const createdWithOtpFailed = await scenario(
    { async exists() { return false; }, async create() { return { _id: ID }; } },
    { async requestOtp() { throw new Error(providerFailureSecret); } }
  );

  const responses = [existing, createdWithOtpSent, createdWithOtpFailed];
  for (const res of responses) {
    assert.equal(res.statusCode, 202);
    assert.equal(res.renderCalls.length, 1);
    assert.equal(res.renderCalls[0].view, 'createAcc');
  }

  const expectedCall = {
    view: 'createAcc',
    locals: {
      error: null,
      success: 'Registration initiated. If a verification code can be sent, check your email.',
      form
    }
  };
  assert.deepEqual(existing.renderCalls[0], expectedCall);
  assert.deepEqual(createdWithOtpSent.renderCalls[0], expectedCall);
  assert.deepEqual(createdWithOtpFailed.renderCalls[0], expectedCall);

  const renderedResponses = [];
  for (const res of responses) renderedResponses.push((await renderRegistrationResponse(res)).rendered);
  assert.equal(renderedResponses[0], renderedResponses[1]);
  assert.equal(renderedResponses[0], renderedResponses[2]);
  assert.ok(renderedResponses[0].includes('success-message'));
  assert.ok(renderedResponses[0].includes(expectedCall.locals.success));
  assert.equal(renderedResponses[0].includes('error-message'), false);
  assert.equal(renderedResponses[0].includes(providerFailureSecret), false);
  assert.equal(renderedResponses[0].includes('provider secret'), false);

  const serializedClientResponses = JSON.stringify(responses.map(res => res.renderCalls));
  assert.equal(serializedClientResponses.includes(providerFailureSecret), false);
  assert.equal(serializedClientResponses.includes('provider secret'), false);
  assert.equal(serializedClientResponses.includes('123456'), false);
  assert.equal(serializedClientResponses.includes('Mongo details'), false);
  assert.equal(serializedClientResponses.includes('session secret'), false);

  // Provider + infrastructure details are sanitized server logs only, not client output.
  const serverLogEvents = serverLogs.filter(([event]) => event === 'Registration OTP request failed');
  assert.equal(serverLogEvents.length, 1);
  assert.equal(JSON.stringify(serverLogs).includes(providerFailureSecret), false);
  assert.equal(JSON.stringify(serverLogs).includes('123456'), false);
});

test('invalid registration input keeps existing generic validation response, not registration success', async () => {
  let called = 0;
  const userModel = { async exists() { called++; }, async create() { called++; } };
  const emailOtpService = { async requestOtp() { called++; } };
  const res = response();
  await createUser({
    body: { email: 'not-an-email', username: ' ', semester: '' },
    session: {}, app: app(userModel, emailOtpService), headers: {}
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.renderCalls[0].view, 'createAcc');
  assert.equal(res.renderCalls[0].locals.error, 'A valid email, name, and semester are required.');
  assert.equal(res.renderCalls[0].locals.success, undefined);
  assert.equal(res.renderCalls[0].locals.error === res.renderCalls[0].locals.success, false);
  const rendered = (await renderRegistrationResponse(res)).rendered;
  assert.ok(rendered.includes('error-message'));
  assert.ok(rendered.includes('A valid email, name, and semester are required.'));
  assert.equal(rendered.includes('success-message'), false);
  assert.equal(called, 0);
});
