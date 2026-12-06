'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  SESSION_SECRET_MIN_LENGTH,
  establishAuthenticatedSession,
  establishLegacyAuthenticatedSession,
  isMinimalSessionUser,
  isLegacySessionUser,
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
      legacyAuth: false,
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

const LEGACY_OBJECT_ID = new mongoose.Types.ObjectId().toString();

function legacyUser(overrides = {}) {
  return {
    _id: LEGACY_OBJECT_ID,
    Userid: 'student-42',
    username: 'Test User',
    semester: 'Student',
    bio: 'hello',
    sessionVersion: 7,
    ...overrides
  };
}

function legacySession() {
  return {
    user: { _id: 'old', Userid: 'old' },
    legacyAuth: false,
    regenerate(callback) { callback(null); },
    save(callback) { callback(null); }
  };
}

test('establishLegacyAuthenticatedSession rejects invalid user data before session regeneration', async () => {
  const invalidUsers = [
    null,
    undefined,
    'user',
    [],
    {},
    legacyUser({ _id: undefined }),
    legacyUser({ _id: null }),
    legacyUser({ _id: '' }),
    legacyUser({ _id: 'not-an-object-id' }),
    legacyUser({ _id: '0123456789ab' }),
    legacyUser({ _id: '0123456789abcdef0123456' }),
    legacyUser({ _id: '0123456789abcdef012345678' }),
    legacyUser({ _id: { toString() { return LEGACY_OBJECT_ID; } } }),
    legacyUser({ Userid: undefined }),
    legacyUser({ Userid: '' }),
    legacyUser({ Userid: '   ' }),
    legacyUser({ username: undefined }),
    legacyUser({ username: '' }),
    legacyUser({ username: '   ' }),
    legacyUser({ semester: undefined }),
    legacyUser({ semester: '' }),
    legacyUser({ semester: '   ' })
  ];

  for (const user of invalidUsers) {
    let regenerateCalls = 0;
    let saveCalls = 0;
    const session = {
      regenerate(callback) { regenerateCalls += 1; callback(null); },
      save(callback) { saveCalls += 1; callback(null); }
    };

    await assert.rejects(() => establishLegacyAuthenticatedSession(session, user), TypeError);
    assert.equal(regenerateCalls, 0);
    assert.equal(saveCalls, 0);
    assert.ok(!('user' in session));
    assert.ok(!('legacyAuth' in session));
  }
});

test('establishLegacyAuthenticatedSession regenerates before assigning authenticated data and awaits save', async () => {
  const order = [];
  const saved = [];
  const session = {
    user: { _id: 'old-user', Userid: 'old' },
    legacyAuth: false,
    regenerate(callback) {
      order.push('regenerate');
      // Authenticated data is not assigned before regeneration completes.
      assert.ok(!('user' in session) || session.user === undefined || session.user._id === 'old-user');
      setImmediate(() => {
        order.push('regenerate-end');
        callback(null);
      });
    },
    save(callback) {
      order.push('save-start');
      saved.push({ user: session.user, legacyAuth: session.legacyAuth, notificationCount: session.notificationCount });
      setImmediate(() => {
        order.push('save-end');
        callback(null);
      });
    }
  };

  const user = legacyUser();
  const original = JSON.parse(JSON.stringify(user));
  await establishLegacyAuthenticatedSession(session, user, { notificationCount: 3 });

  assert.deepEqual(order, ['regenerate', 'regenerate-end', 'save-start', 'save-end']);
  assert.equal(session.legacyAuth, true);
  assert.equal(session.notificationCount, 3);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].legacyAuth, true);
  assert.equal(saved[0].notificationCount, 3);
  assert.equal(saved[0].user.Userid, 'student-42');
  // Snapshot, not a live reference; original user object is not mutated.
  assert.notEqual(session.user, user);
  assert.deepEqual(JSON.parse(JSON.stringify(user)), original);
  // Legacy snapshot never carries sessionVersion, keeping it strictly separate from minimal sessions.
  assert.ok(!('sessionVersion' in session.user));
  assert.equal(session.user.bio, 'hello');
  assert.equal(isMinimalSessionUser(session.user), false);
});

test('legacy session regeneration never reuses old CSRF token', async () => {
  const oldToken = 'c'.repeat(64);
  const session = {
    csrfToken: oldToken,
    user: { _id: 'old-user', Userid: 'old' },
    regenerate(callback) { delete session.csrfToken; delete session.user; callback(null); },
    save(callback) { callback(null); }
  };

  await establishLegacyAuthenticatedSession(session, legacyUser());

  assert.notEqual(session.csrfToken, oldToken);
  assert.match(session.csrfToken, /^[a-f0-9]{64}$/);
  assert.equal(session.legacyAuth, true);
});

test('establishLegacyAuthenticatedSession stores notification count only when supplied', async () => {
  const session = legacySession();
  await establishLegacyAuthenticatedSession(session, legacyUser());
  assert.ok(!('notificationCount' in session));

  const session2 = legacySession();
  await establishLegacyAuthenticatedSession(session2, legacyUser(), { notificationCount: 0 });
  assert.equal(session2.notificationCount, 0);
});

test('establishLegacyAuthenticatedSession propagates regeneration errors and does not save or assign', async () => {
  let saveCalls = 0;
  const session = {
    regenerate(callback) { callback(new Error('regeneration failed')); },
    save(callback) { saveCalls += 1; callback(null); }
  };

  await assert.rejects(() => establishLegacyAuthenticatedSession(session, legacyUser()), /regeneration failed/);
  assert.equal(saveCalls, 0);
  assert.ok(!('user' in session));
  assert.ok(!('legacyAuth' in session));
});

test('establishLegacyAuthenticatedSession propagates save errors', async () => {
  const session = {
    regenerate(callback) { callback(null); },
    save(callback) { callback(new Error('save failed')); }
  };

  await assert.rejects(() => establishLegacyAuthenticatedSession(session, legacyUser()), /save failed/);
});

test('establishLegacyAuthenticatedSession rejects invalid session and notification count before regeneration', async () => {
  const invalidSessions = [
    null,
    undefined,
    {},
    { save(callback) { callback(null); } },
    { regenerate(callback) { callback(null); } },
    { regenerate: null, save(callback) { callback(null); } },
    { regenerate(callback) { callback(null); }, save: null }
  ];

  for (const session of invalidSessions) {
    await assert.rejects(() => establishLegacyAuthenticatedSession(session, legacyUser()), TypeError);
  }

  for (const notificationCount of [-1, 1.5, NaN, Infinity, '1', null]) {
    let regenerateCalls = 0;
    const session = { regenerate(callback) { regenerateCalls += 1; callback(null); }, save(callback) { callback(null); } };
    await assert.rejects(() => establishLegacyAuthenticatedSession(session, legacyUser(), { notificationCount }), TypeError);
    assert.equal(regenerateCalls, 0);
  }
});

test('isMinimalSessionUser accepts exactly _id and sessionVersion with valid values only', () => {
  assert.equal(isMinimalSessionUser({ _id: LEGACY_OBJECT_ID, sessionVersion: 0 }), true);
  assert.equal(isMinimalSessionUser({ _id: new mongoose.Types.ObjectId(LEGACY_OBJECT_ID), sessionVersion: 4 }), true);

  for (const user of [
    null,
    undefined,
    {},
    'x',
    [],
    { _id: LEGACY_OBJECT_ID },
    { sessionVersion: 0 },
    { _id: LEGACY_OBJECT_ID, sessionVersion: -1 },
    { _id: LEGACY_OBJECT_ID, sessionVersion: 1.5 },
    { _id: LEGACY_OBJECT_ID, sessionVersion: '0' },
    { _id: LEGACY_OBJECT_ID, sessionVersion: true },
    { _id: LEGACY_OBJECT_ID, sessionVersion: NaN },
    { _id: LEGACY_OBJECT_ID, sessionVersion: Number.MAX_SAFE_INTEGER + 1 },
    { _id: '', sessionVersion: 0 },
    { _id: 'not-an-object-id', sessionVersion: 0 },
    { _id: '0123456789ab', sessionVersion: 0 },
    { _id: '0123456789abcdef0123456', sessionVersion: 0 },
    { _id: '0123456789abcdef012345678', sessionVersion: 0 },
    { _id: { toString() { return LEGACY_OBJECT_ID; } }, sessionVersion: 0 },
    { _id: LEGACY_OBJECT_ID, sessionVersion: 0, username: 'x' },
    { _id: LEGACY_OBJECT_ID, sessionVersion: 0, Userid: 'x', username: 'x', semester: 'x' },
    { _id: LEGACY_OBJECT_ID, sessionVersion: 0, extra: true },
    { _id: LEGACY_OBJECT_ID, sessionVersion: 0, legacyAuth: true }
  ]) {
    assert.equal(isMinimalSessionUser(user), false, JSON.stringify(user));
  }
});

test('isLegacySessionUser requires explicit marker and expected legacy fields, never minimal fallback', () => {
  const session = { legacyAuth: true };
  const legacy = {
    _id: LEGACY_OBJECT_ID,
    Userid: 'student-42',
    username: 'Test User',
    semester: 'Student'
  };

  assert.equal(isLegacySessionUser(session, legacy), true);
  // Arbitrary extra legacy fields are allowed but do not create legacy auth by themselves.
  assert.equal(isLegacySessionUser(session, { ...legacy, bio: 'hi', emailVerified: true }), true);

  // Marker required.
  assert.equal(isLegacySessionUser({}, legacy), false);
  assert.equal(isLegacySessionUser({ legacyAuth: false }, legacy), false);
  assert.equal(isLegacySessionUser({ legacyAuth: 'true' }, legacy), false);
  assert.equal(isLegacySessionUser(null, legacy), false);

  // Expected legacy fields required.
  assert.equal(isLegacySessionUser(session, { ...legacy, _id: undefined }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, _id: 'not-an-object-id' }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, _id: '0123456789ab' }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, _id: '0123456789abcdef0123456' }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, _id: '0123456789abcdef012345678' }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, _id: { toString() { return LEGACY_OBJECT_ID; } } }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, Userid: '' }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, username: '' }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, semester: '' }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, Userid: undefined }), false);

  // Minimal sessions never fall back to legacy.
  assert.equal(isLegacySessionUser(session, { _id: LEGACY_OBJECT_ID, sessionVersion: 0 }), false);
  // Minimal session with additional properties cannot fall back to legacy.
  assert.equal(isLegacySessionUser(session, { _id: LEGACY_OBJECT_ID, sessionVersion: 0, ...legacy }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, sessionVersion: 0 }), false);
  assert.equal(isLegacySessionUser(session, { ...legacy, sessionVersion: 'x' }), false);
});

test('establishLegacyAuthenticatedSession uses explicit legacy snapshot whitelist', async () => {
  const order = [];
  const session = {
    regenerate(callback) { callback(null); },
    save(callback) { callback(null); }
  };
  const user = legacyUser({
    profilePic: '/uploads/avatar.png',
    bio: '  keep bio verbatim  ',
    createdAt: new Date('2020-01-01T00:00:00.000Z'),
    updatedAt: new Date('2021-01-01T00:00:00.000Z'),
    emailNormalized: 'student@example.com',
    emailVerified: true,
    emailVerifiedAt: new Date('2022-01-01T00:00:00.000Z'),
    password: 'secret',
    Password: 'secret',
    passwordHash: 'secret',
    otp: '123456',
    otpHash: Buffer.alloc(32),
    otpSecret: 'secret',
    emailOtp: '123456',
    __v: 99,
    sessionVersion: 7,
    arbitrary: { nested: true },
    extra: 'nope'
  });

  await establishLegacyAuthenticatedSession(session, user, { notificationCount: 1 });

  assert.deepEqual(Object.keys(session.user).sort(), ['Userid', '_id', 'bio', 'profilePic', 'semester', 'username'].sort());
  assert.deepEqual(session.user, {
    _id: LEGACY_OBJECT_ID,
    Userid: 'student-42',
    username: 'Test User',
    semester: 'Student',
    profilePic: '/uploads/avatar.png',
    bio: '  keep bio verbatim  '
  });
  assert.equal(session.legacyAuth, true);
  assert.equal(session.notificationCount, 1);
  assert.ok(!('sessionVersion' in session.user));
  assert.ok(!('emailVerified' in session.user));
  assert.ok(!('emailVerifiedAt' in session.user));
  assert.ok(!('emailNormalized' in session.user));
  assert.ok(!('password' in session.user));
  assert.ok(!('Password' in session.user));
  assert.ok(!('passwordHash' in session.user));
  assert.ok(!('otp' in session.user));
  assert.ok(!('otpHash' in session.user));
  assert.ok(!('otpSecret' in session.user));
  assert.ok(!('emailOtp' in session.user));
  assert.ok(!('__v' in session.user));
  assert.ok(!('createdAt' in session.user));
  assert.ok(!('updatedAt' in session.user));
  assert.ok(!('arbitrary' in session.user));
  assert.ok(!('extra' in session.user));
  assert.ok(!order.length);
});
