'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { addComment } = require('../../controllers/noteController');
const { Event } = require('../../models/noteModel');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

test('addComment rejects invalid item types without querying a model', async t => {
  const findById = t.mock.method(Event, 'findById', async () => {
    throw new Error('should not query');
  });
  t.after(() => findById.mock.restore());

  const app = createApp({ notificationCounts: new Map(), notifications: new Map() });
  app.set('io', { to() { return { emit() {} }; } });
  const req = createRequest({ session: {}, user: { _id: '0123456789abcdef01234567', username: 'Test' }, headers: {}, body: { itemType: 'invalid', itemId: '0123456789abcdef0123456a', text: 'hello' }, app });
  const res = createControllerResponse();

  await addComment(req, res);

  assert.deepEqual(res.redirects, ['/']);
  assert.equal(findById.mock.callCount(), 0);
});

test('addComment adds a trimmed event comment and emits only sanitized populated author + event fields', async t => {
  const userId = '0123456789abcdef01234567';
  const eventId = '0123456789abcdef0123456a';
  const initial = { _id: eventId, userId, comments: [], saved: false, async save() { this.saved = true; } };
  const addedComment = {
    _id: 'comment-1',
    user: {
      _id: userId,
      username: 'Test',
      name: 'Test Name',
      displayName: 'Display Name',
      semester: 'Student',
      bio: 'Public bio',
      profilePic: '/uploads/legacy-private.png',
      email: 'private@example.com',
      emailNormalized: 'private@example.com',
      emailVerified: true,
      emailVerifiedAt: new Date(),
      sessionVersion: 99,
      password: 'password-secret',
      passwordHash: 'password-hash-secret',
      token: 'token-secret',
      tokens: ['token-secret'],
      otp: 'OTP-SECRET-123456',
      otpHash: Buffer.alloc(32, 1),
      otpCode: 'OTP-SECRET-123456',
      otpSecret: 'otp-secret',
      csrfToken: 'csrf-secret',
      session: { secret: 'session-secret' },
      sessionId: 'session-id',
      sessionID: 'session-id',
      sid: 'session-id',
      arbitrary: 'private-property'
    },
    text: 'hello',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    privateField: 'must not escape'
  };
  const populated = { _id: eventId, comments: [addedComment], populateCalls: [], async populate(name) { this.populateCalls.push(name); return this; } };
  let findCalls = 0;
  const findById = t.mock.method(Event, 'findById', id => {
    assert.equal(id, eventId);
    findCalls += 1;
    return findCalls === 1 ? initial : populated;
  });
  t.after(() => findById.mock.restore());

  const emitted = [];
  const io = { to(room) { return { emit(event, payload) { emitted.push({ room, event, payload }); } }; } };
  const app = createApp({ notificationCounts: new Map(), notifications: new Map() });
  app.set('io', io);
  const req = createRequest({
    session: {},
    user: { _id: userId, username: 'Test' },
    headers: {},
    body: { itemType: 'event', itemId: eventId, text: '  hello  ', redirectTo: `/Events/${eventId}` },
    app
  });
  const res = createControllerResponse();

  await addComment(req, res);

  assert.equal(initial.saved, true);
  assert.deepEqual(initial.comments, [{ user: userId, text: 'hello' }]);
  assert.deepEqual(populated.populateCalls, ['comments.user']);
  assert.equal(findById.mock.callCount(), 2);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, `event:${eventId}`);
  assert.equal(emitted[0].event, 'comment:new');
  assert.equal(emitted[0].payload.itemId, eventId);
  assert.deepEqual(emitted[0].payload.comment, {
    _id: 'comment-1',
    user: {
      _id: userId,
      username: 'Test',
      semester: 'Student',
      bio: 'Public bio',
      profilePic: '/images/default.png'
    },
    text: 'hello',
    createdAt: new Date(0),
    updatedAt: new Date(0)
  });
  const serialized = JSON.stringify(emitted[0].payload);
  for (const sensitiveValue of ['private@example.com', 'password-secret', 'password-hash-secret', 'token-secret', 'OTP-SECRET-123456', 'otp-secret', 'csrf-secret', 'session-secret', 'session-id', 'must not escape', '/uploads/legacy-private.png']) {
    assert.equal(serialized.includes(sensitiveValue), false, sensitiveValue);
  }
  assert.equal(serialized.includes('emailNormalized'), false);
  assert.equal(serialized.includes('emailVerified'), false);
  assert.equal(serialized.includes('emailVerifiedAt'), false);
  assert.equal(serialized.includes('sessionVersion'), false);
  assert.equal(serialized.includes('privateField'), false);
  assert.deepEqual(res.redirects, [`/Events/${eventId}`]);
});
