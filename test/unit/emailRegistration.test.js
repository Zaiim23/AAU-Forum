'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
