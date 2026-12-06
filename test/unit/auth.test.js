'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  formatDate,
  exposeSessionUser,
  requireLogin
} = require('../../middleware/auth');
const { dbUser } = require('../../models/noteModel');
const { createApp, createRequest, createResponse } = require('../helpers/http');

test('formatDate formats a valid date in en-US without seconds', () => {
  const date = new Date(2024, 0, 2, 3, 4, 5);
  assert.equal(formatDate(date), 'Jan 2, 2024, 03:04');
});

test('formatDate accepts valid date strings', () => {
  const formatted = formatDate('2024-01-02T03:04:05');
  assert.match(formatted, /^Jan 2, 2024, /);
  assert.doesNotMatch(formatted, /03:04:05/);
});

test('formatDate returns an empty string for invalid input', () => {
  assert.equal(formatDate('not-a-date'), '');
  assert.equal(formatDate(''), '');
  assert.equal(formatDate(undefined), '');
  assert.equal(formatDate(NaN), '');
  assert.equal(formatDate(new Date(NaN)), '');
  assert.equal(formatDate({}), '');
});

test('formatDate treats null as epoch zero', () => {
  assert.equal(formatDate(null), formatDate(0));
});

test('requireLogin calls next and preserves legacy session user during transition', async () => {
  const user = { _id: '0123456789abcdef01234567', Userid: 'test-user', username: 'Test User', semester: 'Student' };
  const req = createRequest({ session: { user, legacyAuth: true } });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => {
    nextCalls += 1;
  });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, user);
  assert.equal(res.locals.currentUser, user);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.renderCalls, []);
});

test('requireLogin rejects missing or falsy session users', async () => {
  for (const session of [{}, { user: null }, { user: undefined }, { user: false }, { user: '' }, { user: 0 }]) {
    const req = createRequest({ session });
    const res = createResponse();
    let nextCalls = 0;

    await requireLogin(req, res, () => {
      nextCalls += 1;
    });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 401);
    assert.equal(res.renderCalls.length, 1);
    assert.equal(res.renderCalls[0].view, 'login');
    assert.deepEqual(res.renderCalls[0].locals, { error: 'You must be logged in.' });
  }
});

const OBJECT_ID = new mongoose.Types.ObjectId().toString();

function minimalSession(sessionVersion = 0) {
  return { user: { _id: OBJECT_ID, sessionVersion } };
}

function verifiedUser(sessionVersion = 0, overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(OBJECT_ID),
    username: 'Test User',
    semester: 'Student',
    emailVerified: true,
    emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    sessionVersion,
    ...overrides
  };
}

test('requireLogin rejects missing session identity for minimal sessions', async () => {
  for (const session of [
    {},
    { user: null },
    { user: {} },
    { user: { _id: OBJECT_ID } },
    { user: { sessionVersion: 0 } },
    { user: { _id: OBJECT_ID, sessionVersion: -1 } },
    { user: { _id: OBJECT_ID, sessionVersion: 1.5 } },
    { user: { _id: 'not-an-object-id', sessionVersion: 0 } }
  ]) {
    const req = createRequest({ session });
    const res = createResponse();
    let nextCalls = 0;

    await requireLogin(req, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 401);
  }
});

test('requireLogin rejects missing user for minimal session', async t => {
  const findById = t.mock.method(dbUser, 'findById', async () => null);
  t.after(() => findById.mock.restore());

  const req = createRequest({ session: minimalSession(0) });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  assert.equal(findById.mock.callCount(), 1);
});

test('requireLogin rejects unverified user for minimal session', async t => {
  const findById = t.mock.method(dbUser, 'findById', async () => verifiedUser(0, { emailVerified: false }));
  t.after(() => findById.mock.restore());

  const req = createRequest({ session: minimalSession(0) });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  assert.equal(findById.mock.callCount(), 1);
});

test('requireLogin rejects session-version mismatch for minimal session', async t => {
  const findById = t.mock.method(dbUser, 'findById', async () => verifiedUser(1));
  t.after(() => findById.mock.restore());

  const req = createRequest({ session: minimalSession(0) });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  assert.equal(findById.mock.callCount(), 1);
});

test('requireLogin accepts matching session version and verified email for minimal session', async t => {
  const freshUser = verifiedUser(3);
  const findById = t.mock.method(dbUser, 'findById', async id => {
    assert.equal(id, OBJECT_ID);
    return freshUser;
  });
  t.after(() => findById.mock.restore());

  const req = createRequest({ session: minimalSession(3) });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, freshUser);
  assert.equal(res.locals.currentUser, freshUser);
  assert.equal(findById.mock.callCount(), 1);
});

test('requireLogin exposes freshly loaded user, not session snapshot', async t => {
  const sessionSnapshot = { _id: OBJECT_ID, sessionVersion: 0 };
  const freshUser = verifiedUser(0, { username: 'Fresh User' });
  const findById = t.mock.method(dbUser, 'findById', async () => freshUser);
  t.after(() => findById.mock.restore());

  const req = createRequest({ session: { user: sessionSnapshot } });
  const res = createResponse();

  await requireLogin(req, res, () => {});

  assert.notEqual(req.user, sessionSnapshot);
  assert.equal(req.user, freshUser);
  assert.equal(res.locals.currentUser, freshUser);
  assert.equal(req.user.username, 'Fresh User');
});

test('requireLogin handles database errors without exposing internal details', async t => {
  const findById = t.mock.method(dbUser, 'findById', async () => { throw new Error('secret Mongo error details'); });
  t.after(() => findById.mock.restore());

  const req = createRequest({ session: minimalSession(0) });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 500);
  assert.equal(res.renderCalls[0].view, 'error');
  assert.equal(res.renderCalls[0].locals.error, 'Unable to log in.');
  assert.ok(!JSON.stringify(res.renderCalls).includes('secret Mongo error details'));
});

test('exposeSessionUser exposes an explicitly marked legacy user and notification data', async () => {
  const user = {
    _id: OBJECT_ID,
    Userid: 'test-user',
    username: 'Test User',
    semester: 'Student'
  };
  const notification = { id: 'notification-1', text: 'hello' };
  const req = createRequest({
    session: { user, notificationCount: 99, legacyAuth: true },
    app: createApp({
      notificationCounts: new Map([[OBJECT_ID, 3]]),
      notifications: new Map([[OBJECT_ID, [notification]]])
    })
  });
  const res = createResponse();
  let nextCalls = 0;

  await exposeSessionUser(req, res, () => {
    nextCalls += 1;
  });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, user);
  assert.equal(res.locals.currentUser, user);
  assert.equal(res.locals.notificationCount, 3);
  assert.deepEqual(res.locals.notifications, [notification]);
  assert.equal(res.locals.formatDate, formatDate);
});

test('exposeSessionUser uses zero session notification count when the map has no count', async () => {
  const user = { _id: OBJECT_ID, Userid: 'test-user', username: 'Test User', semester: 'Student' };
  const req = createRequest({
    session: { user, notificationCount: 4, legacyAuth: true },
    app: createApp({
      notificationCounts: new Map(),
      notifications: new Map()
    })
  });
  const res = createResponse();

  await exposeSessionUser(req, res, () => {});

  assert.equal(res.locals.notificationCount, 4);
  assert.deepEqual(res.locals.notifications, []);
});

test('exposeSessionUser does not use session fallback when map count is zero', async () => {
  const user = { _id: OBJECT_ID, Userid: 'test-user', username: 'Test User', semester: 'Student' };
  const req = createRequest({
    session: { user, notificationCount: 4, legacyAuth: true },
    app: createApp({
      notificationCounts: new Map([[OBJECT_ID, 0]]),
      notifications: new Map()
    })
  });
  const res = createResponse();

  await exposeSessionUser(req, res, () => {});

  assert.equal(res.locals.notificationCount, 0);
});

test('exposeSessionUser exposes no user data without a session user', async () => {
  const req = createRequest({ session: {} });
  const res = createResponse();
  let nextCalls = 0;

  await exposeSessionUser(req, res, () => {
    nextCalls += 1;
  });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, null);
  assert.equal(res.locals.currentUser, null);
  assert.equal(res.locals.notificationCount, 0);
  assert.deepEqual(res.locals.notifications, []);
  assert.equal(res.locals.formatDate, formatDate);
});

test('exposeSessionUser does not expose invalid session users', async () => {
  const user = { username: 'No ObjectId' };
  const req = createRequest({ session: { user, legacyAuth: true } });
  const res = createResponse();

  await exposeSessionUser(req, res, () => {});

  assert.equal(req.user, null);
  assert.equal(res.locals.currentUser, null);
  assert.equal(res.locals.notificationCount, 0);
  assert.deepEqual(res.locals.notifications, []);
});

test('minimal session with additional properties cannot fall back to legacy authentication', async () => {
  const sessionUser = {
    _id: OBJECT_ID,
    sessionVersion: 0,
    Userid: 'test-user',
    username: 'Test User',
    semester: 'Student'
  };
  const req = createRequest({ session: { user: sessionUser, legacyAuth: true } });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
  assert.equal(req.user, null);
});

test('malformed minimal session cannot fall back to legacy authentication', async () => {
  const req = createRequest({
    session: {
      user: {
        _id: OBJECT_ID,
        sessionVersion: 'not-a-version',
        Userid: 'test-user',
        username: 'Test User',
        semester: 'Student'
      },
      legacyAuth: true
    }
  });
  const res = createResponse();
  let nextCalls = 0;

  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
});

test('legacy session requires explicit marker and expected legacy user fields', async () => {
  const legacyUser = {
    _id: OBJECT_ID,
    Userid: 'test-user',
    username: 'Test User',
    semester: 'Student'
  };

  // Without the marker, a legacy-looking snapshot is rejected.
  {
    const req = createRequest({ session: { user: legacyUser } });
    const res = createResponse();
    let nextCalls = 0;
    await requireLogin(req, res, () => { nextCalls += 1; });
    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 401);
  }

  // Marker but missing expected legacy field is rejected.
  for (const field of ['Userid', 'username', 'semester']) {
    const user = { ...legacyUser };
    delete user[field];
    const req = createRequest({ session: { user, legacyAuth: true } });
    const res = createResponse();
    let nextCalls = 0;
    await requireLogin(req, res, () => { nextCalls += 1; });
    assert.equal(nextCalls, 0, field);
    assert.equal(res.statusCode, 401);
  }

  // Explicit marker plus expected legacy fields is preserved.
  {
    const req = createRequest({ session: { user: legacyUser, legacyAuth: true } });
    const res = createResponse();
    let nextCalls = 0;
    await requireLogin(req, res, () => { nextCalls += 1; });
    assert.equal(nextCalls, 1);
  }
});

test('exposeSessionUser hydrates valid minimal sessions from fresh MongoDB user', async t => {
  const freshUser = verifiedUser(2, {
    Userid: 'student-42',
    username: 'Fresh User',
    semester: 'Student',
    profilePic: '/uploads/fresh.png',
    bio: 'Fresh bio',
    // Arbitrary/session-untrusted profile fields come only from MongoDB.
    arbitrary: 'not trusted'
  });
  const findById = t.mock.method(dbUser, 'findById', async id => {
    assert.equal(id, OBJECT_ID);
    return freshUser;
  });
  t.after(() => findById.mock.restore());

  const sessionUser = { _id: OBJECT_ID, sessionVersion: 2 };
  const req = createRequest({
    session: { user: sessionUser },
    app: createApp({ notificationCounts: new Map(), notifications: new Map() })
  });
  const res = createResponse();

  await exposeSessionUser(req, res, () => {});

  assert.equal(findById.mock.callCount(), 1);
  assert.equal(req.user, freshUser);
  assert.equal(res.locals.currentUser, freshUser);
  assert.equal(req.user.username, 'Fresh User');
  assert.equal(req.user.profilePic, '/uploads/fresh.png');
  assert.notEqual(req.user, sessionUser);
  assert.notEqual(res.locals.currentUser, sessionUser);
  // Raw minimal session is not exposed as current user.
  assert.ok(!('username' in sessionUser));
  assert.deepEqual(req.session.user, { _id: OBJECT_ID, sessionVersion: 2 });
});

test('no duplicate user lookup when exposeSessionUser and requireLogin share request-scoped result', async t => {
  const freshUser = verifiedUser(0);
  const findById = t.mock.method(dbUser, 'findById', async () => freshUser);
  t.after(() => findById.mock.restore());

  const req = createRequest({
    session: { user: { _id: OBJECT_ID, sessionVersion: 0 } },
    app: createApp({ notificationCounts: new Map(), notifications: new Map() })
  });
  const res = createResponse();
  let nextCalls = 0;

  await exposeSessionUser(req, res, () => {});
  await requireLogin(req, res, () => { nextCalls += 1; });

  assert.equal(findById.mock.callCount(), 1);
  assert.equal(nextCalls, 1);
  assert.equal(req.user, freshUser);
});

test('exposeSessionUser does not expose missing unverified version-mismatched users', async t => {
  for (const dbUserResult of [
    null,
    undefined,
    verifiedUser(0, { emailVerified: false }),
    verifiedUser(1),
    verifiedUser(0, { sessionVersion: -1 }),
    verifiedUser(0, { sessionVersion: 1.5 })
  ]) {
    const findById = t.mock.method(dbUser, 'findById', async () => dbUserResult);
    const req = createRequest({
      session: { user: { _id: OBJECT_ID, sessionVersion: 0 } },
      app: createApp({ notificationCounts: new Map(), notifications: new Map() })
    });
    const res = createResponse();

    await exposeSessionUser(req, res, () => {});
    assert.equal(req.user, null);
    assert.equal(res.locals.currentUser, null);
    assert.equal(res.locals.notificationCount, 0);

    let protectedNext = 0;
    const protectedRes = createResponse();
    await requireLogin(req, protectedRes, () => { protectedNext += 1; });
    assert.equal(protectedNext, 0);
    assert.equal(protectedRes.statusCode, 401);
    assert.equal(findById.mock.callCount(), 1); // no duplicate lookup on protected check
    findById.mock.restore();
  }
});

test('exposeSessionUser handles database errors safely without duplicate lookup', async t => {
  const findById = t.mock.method(dbUser, 'findById', async () => { throw new Error('secret Mongo error details'); });
  t.after(() => findById.mock.restore());

  const req = createRequest({
    session: { user: { _id: OBJECT_ID, sessionVersion: 0 } },
    app: createApp({ notificationCounts: new Map(), notifications: new Map() })
  });
  const res = createResponse();

  await exposeSessionUser(req, res, () => {});
  assert.equal(req.user, null);
  assert.equal(res.locals.currentUser, null);

  let protectedNext = 0;
  const protectedRes = createResponse();
  await requireLogin(req, protectedRes, () => { protectedNext += 1; });

  assert.equal(protectedNext, 0);
  assert.equal(protectedRes.statusCode, 500);
  assert.equal(protectedRes.renderCalls[0].locals.error, 'Unable to log in.');
  assert.ok(!JSON.stringify(protectedRes.renderCalls).includes('secret Mongo error details'));
  assert.equal(findById.mock.callCount(), 1);
});

test('exposeSessionUser does not query MongoDB for unauthenticated public requests', async t => {
  const findById = t.mock.method(dbUser, 'findById', async () => { throw new Error('should not query'); });
  t.after(() => findById.mock.restore());

  const req = createRequest({ session: {}, app: createApp({ notificationCounts: new Map(), notifications: new Map() }) });
  const res = createResponse();
  let nextCalls = 0;

  await exposeSessionUser(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, null);
  assert.equal(res.locals.currentUser, null);
  assert.equal(findById.mock.callCount(), 0);
});
