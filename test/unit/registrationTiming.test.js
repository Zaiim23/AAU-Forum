'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const { createUser } = require('../../controllers/noteController');

const ID = '0123456789abcdef01234567';
const SUCCESS = 'Registration initiated. If a verification code can be sent, check your email.';
const REGISTRATION = { email: 'a@example.com', username: 'N', semester: 'S' };
const FORM = { email: 'a@example.com', username: 'N', semester: 'S' };

function response() {
  return {
    statusCode: 200,
    renderCalls: [],
    status(code) { this.statusCode = code; return this; },
    render(view, locals) { this.renderCalls.push({ view, locals }); return this; },
    redirect() { this.redirected = true; return this; }
  };
}

function app(userModel, emailOtpService) {
  return { get(name) { return { userModel, emailOtpService }[name]; } };
}

function registrationRequest(userModel, emailOtpService, body = REGISTRATION) {
  return { body, session: {}, app: app(userModel, emailOtpService), headers: {} };
}

function expectedRenderCall() {
  return { view: 'createAcc', locals: { error: null, success: SUCCESS, form: FORM } };
}

function newAccount() {
  return {
    async exists() { return false; },
    async create() { return { _id: ID }; }
  };
}

async function flushScheduledRegistrationOtp() {
  await new Promise(resolve => setImmediate(resolve));
}

async function renderRegistrationResponse(res) {
  const call = res.renderCalls.at(-1);
  assert.ok(call, 'registration renders a response');
  const rendered = await ejs.renderFile(path.join(__dirname, '../../views', `${call.view}.ejs`), {
    csrfToken: 'a'.repeat(64),
    cspNonce: 'test-nonce',
    currentUser: null,
    notifications: [],
    notificationCount: 0,
    formatDate: () => '',
    safeLocalUrl: value => value || '#',
    safeImageUrl: value => value || '#',
    safeProfileHref: () => '#',
    ...call.locals,
    form: call.locals.form || FORM
  });
  return rendered;
}

async function renderedScenario(userModel, emailOtpService) {
  const res = response();
  await createUser(registrationRequest(userModel, emailOtpService), res);
  const rendered = await renderRegistrationResponse(res);
  return { res, rendered };
}

test('new-account registration returns identical rendered output without awaiting pending OTP; OTP starts after persistence + eventually completes', async t => {
  let releaseOtp;
  let persisted = false;
  let otpStarted = false;
  let otpStartedAfterPersistence = false;
  let otpFinished = false;
  let requestedEmail;
  const otpGate = new Promise(resolve => { releaseOtp = resolve; });

  const userModel = {
    async exists() { return false; },
    async create(value) {
      assert.equal(value.emailVerified, false);
      assert.equal(value.emailVerifiedAt, null);
      persisted = true;
      return { _id: ID };
    }
  };
  const emailOtpService = {
    async requestOtp(email) {
      otpStarted = true;
      otpStartedAfterPersistence = persisted;
      requestedEmail = email;
      await otpGate;
      otpFinished = true;
    }
  };

  const existing = await renderedScenario(
    { async exists() { return true; }, async create() { throw new Error('not called'); } },
    { async requestOtp() { throw new Error('not called'); } }
  );

  let res;
  let renderedWhileOtpPending;
  try {
    res = response();
    await createUser(registrationRequest(userModel, emailOtpService), res);
    renderedWhileOtpPending = await renderRegistrationResponse(res);

    assert.equal(res.statusCode, 202);
    assert.equal(res.renderCalls.length, 1);
    assert.deepEqual(res.renderCalls[0], expectedRenderCall());
    assert.equal(renderedWhileOtpPending, existing.rendered);
    assert.equal(renderedWhileOtpPending.includes(SUCCESS), true);
    assert.equal(renderedWhileOtpPending.includes('error-message'), false);
    assert.equal(otpStarted, true);
    assert.equal(otpStartedAfterPersistence, true);
    assert.equal(otpFinished, false); // The pending OTP promise did not block createUser/response rendering.
    assert.equal(requestedEmail, 'a@example.com');
    assert.equal(existing.res.statusCode, 202);
    assert.deepEqual(existing.res.renderCalls[0], expectedRenderCall());
    t.diagnostic('OTP remains pending while the identical generic registration response is returned.');
  } finally {
    releaseOtp();
    await flushScheduledRegistrationOtp();
  }

  assert.equal(otpFinished, true);
  assert.equal(renderedWhileOtpPending, await renderRegistrationResponse(res));
});

test('synchronous + async scheduled OTP failures are caught + logged safely; response + created unverified account + OTP non-invalidation remain unchanged', async t => {
  const secret = 'provider failed + OTP 123456 + token=abc + a@example.com';

  for (const failureMode of ['sync', 'async']) {
    const serverLogs = [];
    const logMock = t.mock.method(console, 'error', (...args) => serverLogs.push(args));
    const created = [];
    const userModel = {
      async exists() { return false; },
      async create(value) { created.push(value); return { _id: ID }; }
    };
    const requestOtp = failureMode === 'sync'
      ? function () { throw new Error(secret); }
      : async function () { throw new Error(secret); };
    const res = response();

    await createUser(registrationRequest(userModel, { requestOtp }), res);
    const renderedBeforeFlush = await renderRegistrationResponse(res);
    await flushScheduledRegistrationOtp();
    const renderedAfterFlush = await renderRegistrationResponse(res);

    assert.equal(res.statusCode, 202);
    assert.equal(res.renderCalls.length, 1); // Scheduled failure neither re-renders nor rejects createUser.
    assert.deepEqual(res.renderCalls[0], expectedRenderCall());
    assert.equal(renderedBeforeFlush, renderedAfterFlush);
    assert.equal(renderedAfterFlush.includes(secret), false);
    assert.equal(renderedAfterFlush.includes('123456'), false);
    assert.equal(created.length, 1);
    assert.equal(created[0].emailVerified, false);
    assert.equal(created[0].emailVerifiedAt, null);
    assert.equal(created[0].sessionVersion, 0);
    assert.equal(created[0].emailNormalized, 'a@example.com');

    const eventLogs = serverLogs.filter(([event]) => event === 'Registration OTP request failed');
    assert.equal(eventLogs.length, 1, failureMode);
    const serializedLogs = JSON.stringify(serverLogs);
    for (const forbidden of [secret, '123456', 'token=abc', 'abc', 'a@example.com']) {
      assert.equal(serializedLogs.includes(forbidden), false, `${failureMode}: ${forbidden}`);
    }
    assert.equal(serializedLogs.includes('Email delivery failed'), false); // The injected raw error isn't exposed; production errors are normalized upstream.
    logMock.mock.restore();
  }
});

test('existing accounts don’t schedule OTP or create + return identical generic rendered output; no extra work runs later', async () => {
  let createCalled = 0;
  let otpCalled = 0;
  const { res, rendered } = await renderedScenario(
    { async exists() { return true; }, async create() { createCalled++; } },
    { async requestOtp() { otpCalled++; } }
  );
  await flushScheduledRegistrationOtp();

  assert.equal(res.statusCode, 202);
  assert.deepEqual(res.renderCalls[0], expectedRenderCall());
  assert.equal(rendered, (await renderedScenario(
    { async exists() { return true; }, async create() { throw new Error('not called'); } },
    { async requestOtp() { throw new Error('not called'); } }
  )).rendered);
  assert.equal(createCalled, 0);
  assert.equal(otpCalled, 0);
});

test('duplicate create conflict + account-creation failure don’t schedule OTP; existing error handling + output preserved', async t => {
  let otpCalled = 0;
  const emailOtpService = { async requestOtp() { otpCalled++; } };

  const conflictRes = response();
  await createUser(registrationRequest({
    async exists() { return false; },
    async create() { throw Object.assign(new Error('duplicate detail'), { code: 11000 }); }
  }, emailOtpService), conflictRes);
  await flushScheduledRegistrationOtp();

  assert.equal(conflictRes.statusCode, 202);
  assert.deepEqual(conflictRes.renderCalls[0], expectedRenderCall());
  assert.equal(otpCalled, 0);

  const serverLogs = [];
  t.mock.method(console, 'error', (...args) => serverLogs.push(args));
  const secret = 'database failed + provider failed + OTP 123456 + session_secret=x + token=abc + a@example.com';
  const failedRes = response();
  await createUser(registrationRequest({
    async exists() { return false; },
    async create() { throw new Error(secret); }
  }, emailOtpService), failedRes);
  await flushScheduledRegistrationOtp();

  assert.equal(failedRes.statusCode, 500);
  assert.deepEqual(failedRes.renderCalls, [{ view: 'error', locals: { error: 'Unable to create your account. Please try again later.' } }]);
  assert.equal(JSON.stringify(failedRes.renderCalls).includes(secret), false);
  assert.equal(JSON.stringify(serverLogs).includes(secret), false);
  assert.equal(serverLogs.some(([event]) => event === 'Registration failed'), true);
  assert.equal(serverLogs.some(([event]) => event === 'Registration OTP request failed'), false);
  assert.equal(otpCalled, 0);
});
