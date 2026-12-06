'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { createEmailOtpVerificationController, isValidOtp } = require('../../controllers/emailOtpVerificationController');

const OBJECT_ID = new mongoose.Types.ObjectId('0123456789abcdef01234567');

function createResponse() {
  return {
    statusCode: 200,
    jsonCalls: [],
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.jsonCalls.push(payload); return this; }
  };
}

function createUser(overrides = {}) {
  return {
    _id: OBJECT_ID,
    emailNormalized: 'user@example.com',
    emailVerified: true,
    sessionVersion: 3,
    ...overrides
  };
}

function createFakes(overrides = {}) {
  const calls = { findOne: [], verify: [], establish: [] };
  const user = createUser();
  const userModel = {
    async findOne(query) { calls.findOne.push(query); return user; },
    ...overrides.userModel
  };
  const otpStore = {
    async verify(email, otp, secret) { calls.verify.push({ email, otp, secret }); return true; },
    ...overrides.otpStore
  };
  const establishAuthenticatedSession = async (session, identity) => { calls.establish.push({ session, identity }); };
  return {
    calls,
    user,
    userModel,
    otpStore,
    establishAuthenticatedSession: overrides.establishAuthenticatedSession || establishAuthenticatedSession,
    otpSecret: 'test-otp-secret',
    ...overrides
  };
}

function createController(fakes) {
  return createEmailOtpVerificationController(fakes);
}

test('valid email and OTP normalize email, verify through existing store, and establish minimal session after persistence', async () => {
  const order = [];
  const session = { regenerate(callback) { callback(null); }, save(callback) { callback(null); } };
  const calls = { findOne: [], verify: [], establish: [] };
  const user = createUser();

  const controller = createEmailOtpVerificationController({
    userModel: { async findOne(query) { calls.findOne.push(query); return user; } },
    otpStore: { async verify(email, otp, secret) { calls.verify.push({ email, otp, secret }); order.push('otp'); return true; } },
    otpSecret: 'test-otp-secret',
    async establishAuthenticatedSession(passedSession, identity) {
      order.push('session-start');
      assert.equal(passedSession, session);
      calls.establish.push({ passedSession, identity });
      await new Promise(resolve => setImmediate(resolve));
      order.push('session-saved');
    }
  });

  const res = createResponse();
  await controller({ session, body: { email: '  USER@Example.COM  ', otp: '123456' } }, res);

  assert.deepEqual(calls.findOne, [{ emailNormalized: 'user@example.com' }]);
  assert.deepEqual(calls.verify, [{ email: 'user@example.com', otp: '123456', secret: 'test-otp-secret' }]);
  assert.deepEqual(calls.establish, [{ passedSession: session, identity: { userId: OBJECT_ID.toString(), sessionVersion: 3 } }]);
  assert.deepEqual(order, ['otp', 'session-start', 'session-saved']);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.jsonCalls, [{ ok: true, message: 'Login code verified.' }]);
  assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('test-otp-secret'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('user@example.com'));
});

test('unverified account is marked verified after OTP before session establishment', async () => {
  const calls = [];
  const controller = createEmailOtpVerificationController({
    userModel: {
      async findOne() { calls.push('findOne'); return createUser({ emailVerified: false }); },
      async findOneAndUpdate() { calls.push('update'); return createUser({ emailVerified: true }); }
    },
    otpStore: { async verify() { calls.push('verify'); return true; } },
    otpSecret: 'secret',
    async establishAuthenticatedSession() { calls.push('session'); }
  });
  const res = createResponse();

  await controller({ session: {}, body: { email: 'user@example.com', otp: '123456' } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, ['verify', 'findOne', 'update', 'session']); // OTP, verified persistence, then session
  assert.ok(!JSON.stringify(res.jsonCalls).includes('user@example.com'));
});

test('unknown account undergoes OTP verification first and valid OTP is consumed but no session is established', async () => {
  const calls = [];
  const controller = createEmailOtpVerificationController({
    userModel: { async findOne() { calls.push('findOne'); return null; } },
    otpStore: { async verify() { calls.push('verify'); return true; } },
    otpSecret: 'secret',
    async establishAuthenticatedSession() { calls.push('session'); }
  });
  const res = createResponse();

  await controller({ session: {}, body: { email: 'unknown@example.com', otp: '123456' } }, res);

  assert.equal(res.statusCode, 401);
  assert.deepEqual(calls, ['verify', 'findOne']); // valid OTP consumed; no restore; no session
  assert.ok(!JSON.stringify(res.jsonCalls).includes('unknown@example.com'));
});

test('malformed OTP is rejected before account lookup, OTP verification, or session establishment', async () => {
  for (const otp of [undefined, null, '', '12345', '1234567', '12345a', 'a12345', '123456 ', ' 123456', '123456\n', '123456 ', '１２３４５６', '123-456', 123456, {}, []]) {
    const calls = [];
    const controller = createEmailOtpVerificationController({
      userModel: { async findOne() { calls.push('findOne'); return createUser(); } },
      otpStore: { async verify() { calls.push('verify'); return true; } },
      otpSecret: 'secret',
      async establishAuthenticatedSession() { calls.push('session'); }
    });
    const res = createResponse();

    await controller({ session: {}, body: { email: 'user@example.com', otp } }, res);

    assert.equal(res.statusCode, 400, String(otp));
    assert.deepEqual(calls, []);
    assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
  }
});

test('missing or malformed email is rejected safely', async () => {
  for (const email of [undefined, null, '', ' ', 'not-an-email', 'a@', '@example.com', 'a@example', 'a b@example.com', 'a@@example.com', 123, {}]) {
    const calls = [];
    const controller = createEmailOtpVerificationController({
      userModel: { async findOne() { calls.push('findOne'); return createUser(); } },
      otpStore: { async verify() { calls.push('verify'); return true; } },
      otpSecret: 'secret',
      async establishAuthenticatedSession() { calls.push('session'); }
    });
    const res = createResponse();

    await controller({ session: {}, body: { email, otp: '123456' } }, res);

    assert.equal(res.statusCode, 400, String(email));
    assert.deepEqual(calls, []);
  }
});

test('incorrect expired and consumed OTP outcomes are generic, no user lookup, and no session', async () => {
  for (const verified of [false, undefined, null, 1, 'true', { valid: true }]) {
    const calls = [];
    const controller = createEmailOtpVerificationController({
      userModel: { async findOne() { calls.push('findOne'); return createUser(); } },
      otpStore: { async verify() { return verified; } },
      otpSecret: 'secret',
      async establishAuthenticatedSession() { calls.push('session'); }
    });
    const res = createResponse();

    await controller({ session: {}, body: { email: 'user@example.com', otp: '123456' } }, res);

    assert.equal(res.statusCode, 401);
    assert.deepEqual(calls, []); // invalid OTP: no user lookup or session establishment
    assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
    assert.ok(!JSON.stringify(res.jsonCalls).includes('hash'));
  }
});

test('OTP store failures are generic and no session is established', async () => {
  const calls = [];
  const controller = createEmailOtpVerificationController({
    userModel: { async findOne() { return createUser(); } },
    otpStore: { async verify() { throw new Error('secret Mongo hash and provider details'); } },
    otpSecret: 'secret',
    async establishAuthenticatedSession() { calls.push('session'); }
  });
  const res = createResponse();

  await controller({ session: {}, body: { email: 'user@example.com', otp: '123456' } }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(calls.length, 0);
  assert.ok(!JSON.stringify(res.jsonCalls).includes('secret'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('Mongo'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('123456'));
});

test('user lookup database errors are generic', async () => {
  const controller = createEmailOtpVerificationController({
    userModel: { async findOne() { throw new Error('secret database details'); } },
    otpStore: { async verify() { return true; } },
    otpSecret: 'secret',
    async establishAuthenticatedSession() {}
  });
  const res = createResponse();

  await controller({ session: {}, body: { email: 'user@example.com', otp: '123456' } }, res);

  assert.equal(res.statusCode, 503);
  assert.ok(!JSON.stringify(res.jsonCalls).includes('secret'));
});

test('session establishment failure after OTP success is generic and token is not restored or recreated', async () => {
  let verifyCalls = 0;
  let invalidateCalls = 0;
  const controller = createEmailOtpVerificationController({
    userModel: { async findOne() { return createUser(); } },
    otpStore: {
      async verify() { verifyCalls += 1; return true; },
      async invalidate() { invalidateCalls += 1; }
    },
    otpSecret: 'secret',
    async establishAuthenticatedSession() { throw new Error('secret session regeneration/save details'); }
  });
  const res = createResponse();

  await controller({ session: {}, body: { email: 'user@example.com', otp: '123456' } }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(verifyCalls, 1);
  assert.equal(invalidateCalls, 0);
  assert.ok(!JSON.stringify(res.jsonCalls).includes('secret'));
  assert.ok(!JSON.stringify(res.jsonCalls).includes('regeneration'));
});

test('no session establishment occurs before successful verification', async () => {
  let verifyResolve;
  let sessionCalls = 0;
  const controller = createEmailOtpVerificationController({
    userModel: { async findOne() { return createUser(); } },
    otpStore: { verify() { return new Promise(resolve => { verifyResolve = resolve; }); } },
    otpSecret: 'secret',
    async establishAuthenticatedSession() { sessionCalls += 1; }
  });

  const pending = controller({ session: {}, body: { email: 'user@example.com', otp: '123456' } }, createResponse());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sessionCalls, 0);
  verifyResolve(true);
  await pending;
  assert.equal(sessionCalls, 1);
});

test('malformed user records cannot establish authentication', async () => {
  for (const user of [createUser({ _id: null }), createUser({ _id: 'not-an-object-id' }), createUser({ sessionVersion: -1 }), createUser({ sessionVersion: 1.5 }), createUser({ sessionVersion: Number.MAX_SAFE_INTEGER + 1 })]) {
    let sessionCalls = 0;
    const controller = createEmailOtpVerificationController({
      userModel: { async findOne() { return user; } },
      otpStore: { async verify() { return true; } },
      otpSecret: 'secret',
      async establishAuthenticatedSession() { sessionCalls += 1; }
    });
    const res = createResponse();

    await controller({ session: {}, body: { email: 'user@example.com', otp: '123456' } }, res);

    assert.equal(res.statusCode, 401);
    assert.equal(sessionCalls, 0);
  }
});

test('dependency validation requires user model, OTP store, HMAC secret, and session helper', () => {
  const valid = createFakes();
  for (const options of [
    undefined,
    {},
    { ...valid, userModel: null },
    { ...valid, userModel: {} },
    { ...valid, userModel: { findOne: 'x' } },
    { ...valid, otpStore: null },
    { ...valid, otpStore: {} },
    { ...valid, otpStore: { verify: 'x' } },
    { ...valid, otpSecret: '' },
    { ...valid, otpSecret: '   ' },
    { ...valid, otpSecret: null },
    { ...valid, otpSecret: undefined },
    { ...valid, establishAuthenticatedSession: null },
    { ...valid, establishAuthenticatedSession: 'x' }
  ]) {
    assert.throws(() => createController(options), TypeError);
  }

  assert.doesNotThrow(() => createController(valid));
});

test('OTP must be exactly six ASCII digits', () => {
  assert.equal(isValidOtp('123456'), true);
  assert.equal(isValidOtp('000000'), true);
  assert.equal(isValidOtp('１２３４５６'), false);
  assert.equal(isValidOtp('123456 '), false);
  assert.equal(isValidOtp('12345'), false);
  assert.equal(isValidOtp('1234567'), false);
  assert.equal(isValidOtp(123456), false);
});
