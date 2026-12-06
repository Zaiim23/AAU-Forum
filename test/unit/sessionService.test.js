'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  SESSION_SECRET_MIN_LENGTH,
  establishAuthenticatedSession,
  isMinimalSessionUser,
  destroySession,
  getSessionSecret,
  isProduction,
  isValidSessionSecret,
  sessionCookieClearOptions,
  sessionCookieOptions
} = require('../../services/sessionService');

const SECURE_SECRET = 'x'.repeat(32);
const VALID_OBJECT_ID = new mongoose.Types.ObjectId().toString();

test('session constants preserve seven-day lifetime and explicit cookie name', () => {
  assert.equal(SESSION_COOKIE_NAME, 'aau-forum.sid');
  assert.equal(SESSION_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(SESSION_SECRET_MIN_LENGTH, 32);
});

test('production detection reads NODE_ENV without printing values', () => {
  assert.equal(isProduction({ NODE_ENV: 'production' }), true);
  assert.equal(isProduction({ NODE_ENV: 'test' }), false);
  assert.equal(isProduction({ NODE_ENV: 'development' }), false);
  assert.equal(isProduction({}), false);
});

test('session cookie options keep httpOnly, lax, secure setting and matching clearing options', () => {
  assert.deepEqual(sessionCookieOptions(false), {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: false
  });
  assert.deepEqual(sessionCookieOptions(true), {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: true
  });
  assert.deepEqual(sessionCookieClearOptions(true), sessionCookieOptions(true));
});

test('production requires a valid non-empty secure SESSION_SECRET', () => {
  assert.throws(
    () => getSessionSecret({ NODE_ENV: 'production' }, 'production'),
    /SESSION_SECRET/
  );

  for (const secret of [
    '',
    '   ',
    'short',
    'development-only-secret',
    'replace-this-with-a-long-random-value',
    'secret',
    'x'.repeat(31),
    null,
    undefined
  ]) {
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: secret }, 'production'),
      /SESSION_SECRET/
    );
  }

  assert.equal(getSessionSecret({ SESSION_SECRET: SECURE_SECRET }, 'production'), SECURE_SECRET);
});

test('development and test use random ephemeral secret without hardcoded fallback', () => {
  for (const nodeEnv of ['development', 'test', undefined]) {
    const first = getSessionSecret({ NODE_ENV: nodeEnv }, nodeEnv);
    const second = getSessionSecret({ NODE_ENV: nodeEnv }, nodeEnv);
    assert.equal(typeof first, 'string');
    assert.ok(first.length >= 32);
    assert.notEqual(first, second);
    assert.notEqual(first, 'development-only-secret');
    assert.notEqual(first, 'replace-this-with-a-long-random-value');
    assert.ok(!first.includes('secret'));
  }
});

test('isValidSessionSecret rejects insecure or short values', () => {
  assert.equal(isValidSessionSecret(SECURE_SECRET), true);
  assert.equal(isValidSessionSecret('x'.repeat(31)), false);
  assert.equal(isValidSessionSecret('development-only-secret'), false);
  assert.equal(isValidSessionSecret('replace-this-with-a-long-random-value'), false);
  assert.equal(isValidSessionSecret('   '), false);
  assert.equal(isValidSessionSecret(''), false);
  assert.equal(isValidSessionSecret(null), false);
  assert.equal(isValidSessionSecret(12345678901234567890123456789012), false);
});

test('establishAuthenticatedSession regenerates before writing identity', async () => {
  const order = [];
  let regenerateSnapshot;
  const session = {
    user: { _id: 'old-user', sessionVersion: 99, username: 'Old' },
    notificationCount: 99,
    regenerate(callback) {
      order.push('regenerate');
      regenerateSnapshot = session.user;
      callback(null);
    },
    save(callback) {
      order.push('save-start');
      assert.deepEqual(session.user, { _id: VALID_OBJECT_ID, sessionVersion: 3 });
      setImmediate(() => {
        order.push('save-end');
        callback(null);
      });
    }
  };

  await establishAuthenticatedSession(session, { userId: VALID_OBJECT_ID, sessionVersion: 3 });

  assert.deepEqual(order, ['regenerate', 'save-start', 'save-end']);
  assert.deepEqual(regenerateSnapshot, { _id: 'old-user', sessionVersion: 99, username: 'Old' });
  assert.deepEqual(session.user, { _id: VALID_OBJECT_ID, sessionVersion: 3 });
  assert.equal(Object.keys(session.user).length, 2);
  assert.ok(!('username' in session.user));
  assert.ok(!('Userid' in session.user));
  assert.ok(!('emailNormalized' in session.user));
  assert.ok(!('emailVerified' in session.user));
  assert.ok(!('emailVerifiedAt' in session.user));
  assert.ok(!('otp' in session.user));
  assert.ok(!('otpSecret' in session.user));
  assert.equal(session.notificationCount, 99);
  assert.equal(typeof session.csrfToken, 'string');
  assert.match(session.csrfToken, /^[a-f0-9]{64}$/);
});

test('establishAuthenticatedSession stores only _id and sessionVersion and converts user id to string', async () => {
  const savedUsers = [];
  const session = {
    regenerate(callback) { callback(null); },
    save(callback) {
      savedUsers.push(session.user);
      callback(null);
    }
  };

  await establishAuthenticatedSession(session, { userId: new mongoose.Types.ObjectId(VALID_OBJECT_ID), sessionVersion: 0 });

  assert.deepEqual(savedUsers, [{ _id: VALID_OBJECT_ID, sessionVersion: 0 }]);
  assert.equal(session.user._id, VALID_OBJECT_ID);
  assert.equal(session.user.sessionVersion, 0);
  assert.equal(isMinimalSessionUser(session.user), true);
});

test('establishAuthenticatedSession accepts strict ObjectId forms and stores lowercase hexadecimal _id', async () => {
  for (const userId of [
    '0123456789abcdef01234567',
    '0123456789ABCDEF01234567',
    new mongoose.Types.ObjectId('0123456789abcdef01234567')
  ]) {
    const saved = [];
    const session = {
      regenerate(callback) { callback(null); },
      save(callback) { saved.push(session.user); callback(null); }
    };

    await establishAuthenticatedSession(session, { userId, sessionVersion: 0 });

    assert.deepEqual(session.user, { _id: '0123456789abcdef01234567', sessionVersion: 0 });
    assert.deepEqual(saved, [{ _id: '0123456789abcdef01234567', sessionVersion: 0 }]);
    assert.equal(isMinimalSessionUser(session.user), true);
  }
});

test('establishAuthenticatedSession propagates regeneration errors and does not save', async () => {
  let saveCalls = 0;
  const session = {
    regenerate(callback) { callback(new Error('regeneration failed')); },
    save(callback) { saveCalls += 1; callback(null); }
  };

  await assert.rejects(
    () => establishAuthenticatedSession(session, { userId: VALID_OBJECT_ID, sessionVersion: 0 }),
    /regeneration failed/
  );
  assert.equal(saveCalls, 0);
  assert.equal('user' in session, false);
});

test('establishAuthenticatedSession propagates save errors', async () => {
  const session = {
    regenerate(callback) { callback(null); },
    save(callback) { callback(new Error('save failed')); }
  };

  await assert.rejects(
    () => establishAuthenticatedSession(session, { userId: VALID_OBJECT_ID, sessionVersion: 0 }),
    /save failed/
  );
});

test('session regeneration never reuses old CSRF token for minimal sessions', async () => {
  const oldToken = 'c'.repeat(64);
  const session = {
    csrfToken: oldToken,
    user: { _id: 'old-user', sessionVersion: 99 },
    regenerate(callback) {
      // express-session regeneration clears old session data, not session methods.
      delete session.csrfToken;
      delete session.user;
      callback(null);
    },
    save(callback) { callback(null); }
  };

  await establishAuthenticatedSession(session, { userId: '0123456789abcdef01234567', sessionVersion: 0 });

  assert.notEqual(session.csrfToken, oldToken);
  assert.match(session.csrfToken, /^[a-f0-9]{64}$/);
  assert.deepEqual(session.user, { _id: '0123456789abcdef01234567', sessionVersion: 0 });
  assert.equal(Object.keys(session.user).length, 2);
});

test('establishAuthenticatedSession rejects invalid session, user id and session version', async () => {
  await assert.rejects(() => establishAuthenticatedSession(null, { userId: VALID_OBJECT_ID, sessionVersion: 0 }), TypeError);
  await assert.rejects(() => establishAuthenticatedSession({}, { userId: VALID_OBJECT_ID, sessionVersion: 0 }), TypeError);

  for (const userId of [
    undefined,
    null,
    '',
    'user-1',
    'object-id-string',
    'not-an-object-id',
    '0123456789abcdef0123456', // too short
    '0123456789ab', // 12-character strings are not accepted for authentication identity
    '0123456789abcdef012345678', // too long
    '0123456789abcdef0123456g', // invalid hex
    { toString() { return ''; } },
    { toString() { return 'user-1'; } },
    { toString() { return VALID_OBJECT_ID; } }, // arbitrary object with valid-looking toString is rejected
    { toString() { throw new Error('nope'); } }
  ]) {
    await assert.rejects(
      () => establishAuthenticatedSession({ regenerate() {}, save() {} }, { userId, sessionVersion: 0 }),
      TypeError
    );
  }

  for (const sessionVersion of [undefined, null, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', true]) {
    await assert.rejects(
      () => establishAuthenticatedSession({ regenerate() {}, save() {} }, { userId: VALID_OBJECT_ID, sessionVersion }),
      TypeError
    );
  }
});

test('establishAuthenticatedSession rejects invalid ObjectIds before session regeneration or mutation', async () => {
  for (const userId of ['user-1', 'object-id-string', '', null, undefined, '0123456789ab', '0123456789abcdef0123456', '0123456789abcdef012345678', { toString() { return VALID_OBJECT_ID; } }]) {
    let regenerateCalls = 0;
    let saveCalls = 0;
    const session = {
      user: { _id: 'old-user', sessionVersion: 9 },
      regenerate(callback) { regenerateCalls += 1; callback(null); },
      save(callback) { saveCalls += 1; callback(null); }
    };
    const before = JSON.parse(JSON.stringify(session));

    await assert.rejects(() => establishAuthenticatedSession(session, { userId, sessionVersion: 0 }), TypeError);
    assert.equal(regenerateCalls, 0);
    assert.equal(saveCalls, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(session)), before);
  }
});

test('establishAuthenticatedSession rejects invalid session object and methods before regeneration', async () => {
  for (const session of [
    null,
    undefined,
    {},
    { save(callback) { callback(null); } },
    { regenerate(callback) { callback(null); } },
    { regenerate: null, save(callback) { callback(null); } },
    { regenerate(callback) { callback(null); }, save: null }
  ]) {
    await assert.rejects(() => establishAuthenticatedSession(session, { userId: VALID_OBJECT_ID, sessionVersion: 0 }), TypeError);
  }
});

test('destroySession completes destruction before clearing matching cookie', async () => {
  const order = [];
  const req = {
    session: {
      destroy(callback) {
        order.push('destroy-start');
        setImmediate(() => {
          order.push('destroy-end');
          callback(null);
        });
      }
    }
  };
  const res = {
    clearCookie(name, options) {
      order.push('clear-cookie');
      assert.equal(name, SESSION_COOKIE_NAME);
      assert.deepEqual(options, sessionCookieClearOptions(true));
    }
  };

  await destroySession(req, res, { secure: true });

  assert.deepEqual(order, ['destroy-start', 'destroy-end', 'clear-cookie']);
});

test('destroySession uses custom cookie name and default secure=false', async () => {
  let cleared;
  const req = { session: { destroy(callback) { callback(null); } } };
  const res = { clearCookie(name, options) { cleared = { name, options }; } };

  await destroySession(req, res, { cookieName: 'custom.sid' });

  assert.equal(cleared.name, 'custom.sid');
  assert.deepEqual(cleared.options, sessionCookieClearOptions(false));
});

test('destroySession propagates destruction errors and does not report success', async () => {
  let clearCookieCalls = 0;
  const req = { session: { destroy(callback) { callback(new Error('destroy failed')); } } };
  const res = { clearCookie() { clearCookieCalls += 1; } };

  await assert.rejects(
    () => destroySession(req, res),
    /destroy failed/
  );
  assert.equal(clearCookieCalls, 1);
});

test('destroySession rejects invalid req/res and missing session', async () => {
  const res = { clearCookie() {} };
  await assert.rejects(() => destroySession(null, res), TypeError);
  await assert.rejects(() => destroySession({}, null), TypeError);
  await assert.rejects(() => destroySession({}, { clearCookie() {} }), TypeError);
  await assert.rejects(() => destroySession({ session: {} }, res), TypeError);
});


test('isMinimalSessionUser accepts exactly _id and sessionVersion with valid values only', () => {
  assert.equal(isMinimalSessionUser({ _id: VALID_OBJECT_ID, sessionVersion: 0 }), true);
  assert.equal(isMinimalSessionUser({ _id: new mongoose.Types.ObjectId(VALID_OBJECT_ID), sessionVersion: 4 }), true);
  for (const user of [
    null, undefined, {}, 'x', [],
    { _id: VALID_OBJECT_ID },
    { sessionVersion: 0 },
    { _id: VALID_OBJECT_ID, sessionVersion: -1 },
    { _id: VALID_OBJECT_ID, sessionVersion: 1.5 },
    { _id: VALID_OBJECT_ID, sessionVersion: '0' },
    { _id: VALID_OBJECT_ID, sessionVersion: true },
    { _id: VALID_OBJECT_ID, sessionVersion: NaN },
    { _id: VALID_OBJECT_ID, sessionVersion: Number.MAX_SAFE_INTEGER + 1 },
    { _id: '', sessionVersion: 0 },
    { _id: 'not-an-object-id', sessionVersion: 0 },
    { _id: VALID_OBJECT_ID, sessionVersion: 0, username: 'x' },
    { _id: VALID_OBJECT_ID, sessionVersion: 0, extra: true },
    { _id: VALID_OBJECT_ID, sessionVersion: 0, extra: true }
  ]) assert.equal(isMinimalSessionUser(user), false);
});
