'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { createEmailOtpVerificationController } = require('../../controllers/emailOtpVerificationController');

const id = new mongoose.Types.ObjectId('0123456789abcdef01234567');
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });

function model(user, update = async () => ({ ...user, emailVerified: true })) {
  return { async findOne() { return user; }, findOneAndUpdate: update };
}

test('unverified user is marked verified atomically before session; sessionVersion unchanged; only _id/sessionVersion session', async () => {
  const calls = [];
  const user = { _id: id, emailNormalized: 'a@example.com', emailVerified: false, sessionVersion: 4 };
  const userModel = model(user, async (filter, update, options) => {
    calls.push(['update', filter, update, options]);
    return { ...user, emailVerified: true, emailVerifiedAt: new Date() };
  });
  const controller = createEmailOtpVerificationController({
    userModel,
    otpStore: { async verify(email, otp, secret) { calls.push(['verify', email, otp, secret]); return true; } },
    otpSecret: 'secret',
    async establishAuthenticatedSession(session, identity) { calls.push(['session', identity]); }
  });
  const res = response();
  await controller({ session: {}, body: { email: ' A@Example.COM ', otp: '123456' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls[0][0], 'verify');
  assert.equal(calls[1][0], 'update');
  assert.equal(calls[2][0], 'session');
  const [filter, update, options] = calls[1].slice(1);
  assert.deepEqual(filter, { _id: id, emailNormalized: 'a@example.com', emailVerified: false, sessionVersion: 4 });
  assert.equal(update.$set.emailVerified, true);
  assert.ok(update.$set.emailVerifiedAt instanceof Date);
  assert.ok(!('sessionVersion' in update.$set));
  assert.deepEqual(options, { new: true, runValidators: true });
  assert.deepEqual(calls[2][1], { userId: id.toString(), sessionVersion: 4 });
  assert.deepEqual(Object.keys(calls[2][1]).sort(), ['sessionVersion', 'userId']);
});

test('atomic verification failure or session failure never creates session or restores OTP', async () => {
  const user = { _id: id, emailNormalized: 'a@example.com', emailVerified: false, sessionVersion: 0 };
  for (const update of [async () => null, async () => { throw new Error('db secret'); }]) {
    let sessionCalls = 0;
    const controller = createEmailOtpVerificationController({ userModel: model(user, update), otpStore: { async verify() { return true; } }, otpSecret: 's', async establishAuthenticatedSession() { sessionCalls++; } });
    const res = response();
    await controller({ session: {}, body: { email: 'a@example.com', otp: '123456' } }, res);
    assert.ok(res.statusCode === 401 || res.statusCode === 503);
    assert.equal(sessionCalls, 0);
    assert.ok(!JSON.stringify(res.body).includes('secret'));
  }

  let invalidations = 0;
  const controller = createEmailOtpVerificationController({
    userModel: model({ ...user, emailVerified: true }),
    otpStore: { async verify() { return true; }, async invalidate() { invalidations++; } },
    otpSecret: 's',
    async establishAuthenticatedSession() { throw new Error('session secret'); }
  });
  const res = response();
  await controller({ session: {}, body: { email: 'a@example.com', otp: '123456' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(invalidations, 0);
});

test('already verified user retains normal OTP login and no verified update', async () => {
  let updates = 0;
  const user = { _id: id, emailNormalized: 'a@example.com', emailVerified: true, sessionVersion: 2 };
  const controller = createEmailOtpVerificationController({ userModel: model(user, async () => { updates++; }), otpStore: { async verify() { return true; } }, otpSecret: 's', async establishAuthenticatedSession() {} });
  const res = response();
  await controller({ session: {}, body: { email: 'a@example.com', otp: '123456' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(updates, 0);
});
