'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  formatDate,
  exposeSessionUser,
  requireLogin
} = require('../../middleware/auth');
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

test('requireLogin calls next and preserves the session user', () => {
  const user = { _id: 'user-1', username: 'Test User' };
  const req = createRequest({ session: { user } });
  const res = createResponse();
  let nextCalls = 0;

  requireLogin(req, res, () => {
    nextCalls += 1;
  });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, user);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.renderCalls, []);
});

test('requireLogin rejects missing or falsy session users', () => {
  for (const session of [{}, { user: null }, { user: undefined }, { user: false }, { user: '' }, { user: 0 }]) {
    const req = createRequest({ session });
    const res = createResponse();
    let nextCalls = 0;

    requireLogin(req, res, () => {
      nextCalls += 1;
    });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 401);
    assert.equal(res.renderCalls.length, 1);
    assert.equal(res.renderCalls[0].view, 'login');
    assert.deepEqual(res.renderCalls[0].locals, { error: 'You must be logged in.' });
  }
});

test('exposeSessionUser exposes an authenticated user and notification data', () => {
  const user = {
    _id: { toString() { return 'user-1'; } },
    username: 'Test User'
  };
  const notification = { id: 'notification-1', text: 'hello' };
  const req = createRequest({
    session: { user, notificationCount: 99 },
    app: createApp({
      notificationCounts: new Map([['user-1', 3]]),
      notifications: new Map([['user-1', [notification]]])
    })
  });
  const res = createResponse();
  let nextCalls = 0;

  exposeSessionUser(req, res, () => {
    nextCalls += 1;
  });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, user);
  assert.equal(res.locals.currentUser, user);
  assert.equal(res.locals.notificationCount, 3);
  assert.deepEqual(res.locals.notifications, [notification]);
  assert.equal(res.locals.formatDate, formatDate);
});

test('exposeSessionUser uses zero session notification count when the map has no count', () => {
  const user = { _id: 'user-1' };
  const req = createRequest({
    session: { user, notificationCount: 4 },
    app: createApp({
      notificationCounts: new Map(),
      notifications: new Map()
    })
  });
  const res = createResponse();

  exposeSessionUser(req, res, () => {});

  assert.equal(res.locals.notificationCount, 4);
  assert.deepEqual(res.locals.notifications, []);
});

test('exposeSessionUser does not use session fallback when map count is zero', () => {
  const user = { _id: 'user-1' };
  const req = createRequest({
    session: { user, notificationCount: 4 },
    app: createApp({
      notificationCounts: new Map([['user-1', 0]]),
      notifications: new Map()
    })
  });
  const res = createResponse();

  exposeSessionUser(req, res, () => {});

  assert.equal(res.locals.notificationCount, 0);
});

test('exposeSessionUser exposes no user data without a session user', () => {
  const req = createRequest({ session: {} });
  const res = createResponse();
  let nextCalls = 0;

  exposeSessionUser(req, res, () => {
    nextCalls += 1;
  });

  assert.equal(nextCalls, 1);
  assert.equal(req.user, null);
  assert.equal(res.locals.currentUser, null);
  assert.equal(res.locals.notificationCount, 0);
  assert.deepEqual(res.locals.notifications, []);
  assert.equal(res.locals.formatDate, formatDate);
});

test('exposeSessionUser handles a session user without an ObjectId', () => {
  const user = { username: 'No ObjectId' };
  const req = createRequest({ session: { user } });
  const res = createResponse();

  exposeSessionUser(req, res, () => {});

  assert.equal(req.user, user);
  assert.equal(res.locals.currentUser, user);
  assert.equal(res.locals.notificationCount, 0);
  assert.deepEqual(res.locals.notifications, []);
});
