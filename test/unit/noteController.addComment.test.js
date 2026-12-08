'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { addComment } = require('../../controllers/noteController');
const { Event } = require('../../models/noteModel');
const { CONTENT_LIMITS } = require('../../services/contentLimits');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

test('addComment rejects invalid item types without querying a model', async t => {
  const update = t.mock.method(Event, 'findOneAndUpdate', async () => {
    throw new Error('should not update');
  });
  const findOne = t.mock.method(Event, 'findOne', async () => {
    throw new Error('should not query');
  });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });

  const app = createApp({ notificationCounts: new Map(), notifications: new Map() });
  app.set('io', { to() { return { emit() {} }; } });
  const req = createRequest({ session: {}, user: { _id: '0123456789abcdef01234567', username: 'Test' }, headers: {}, body: { itemType: 'invalid', itemId: '0123456789abcdef0123456a', text: 'hello' }, app });
  const res = createControllerResponse();

  await addComment(req, res);

  assert.deepEqual(res.redirects, ['/']);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(findOne.mock.callCount(), 0);
});

test('addComment adds a trimmed event comment with one atomic $push and emits only sanitized populated author + event fields', async t => {
  const userId = '0123456789abcdef01234567';
  const eventId = '0123456789abcdef0123456a';
  const addedUser = {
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
  };
  let pushed;
  const update = t.mock.method(Event, 'findOneAndUpdate', async (filter, document, options) => {
    assert.equal(filter._id, eventId);
    assert.equal(filter.$or.length, 2);
    assert.deepEqual(filter.$or[0].comments, { $type: 'array' });
    assert.equal(filter.$or[0].$expr.$lt[1], CONTENT_LIMITS.maxCommentsPerItem);
    assert.deepEqual(filter.$or[1], { comments: { $exists: false } });
    assert.equal(options.returnDocument, 'after');
    assert.deepEqual(options.projection, { userId: 1 });
    pushed = document.$push.comments;
    return { _id: eventId, userId };
  });
  let populated;
  const findById = t.mock.method(Event, 'findById', id => {
    assert.equal(id, eventId);
    populated = {
      _id: eventId,
      userId,
      comments: [{ ...pushed, user: addedUser }],
      populateCalls: [],
      async populate(name) { this.populateCalls.push(name); return this; }
    };
    return populated;
  });
  const save = t.mock.method(Event.prototype, 'save', async () => { throw new Error('must not save a loaded event'); });
  t.after(() => { update.mock.restore(); findById.mock.restore(); save.mock.restore(); });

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

  assert.equal(update.mock.callCount(), 1);
  assert.equal(findById.mock.callCount(), 1);
  assert.equal(save.mock.callCount(), 0);
  assert.deepEqual(Object.keys(update.mock.calls[0].arguments[1]), ['$push']);
  assert.equal(pushed.user, userId);
  assert.equal(pushed.text, 'hello');
  assert.match(pushed._id.toString(), /^[a-f0-9]{24}$/);
  assert.equal(pushed.createdAt, pushed.updatedAt);
  assert.deepEqual(populated.populateCalls, ['comments.user']);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, `event:${eventId}`);
  assert.equal(emitted[0].event, 'comment:new');
  assert.equal(emitted[0].payload.itemId, eventId);
  assert.deepEqual(emitted[0].payload.comment, {
    _id: pushed._id.toString(),
    user: {
      _id: userId,
      username: 'Test',
      semester: 'Student',
      bio: 'Public bio',
      profilePic: '/images/default.png'
    },
    text: 'hello',
    createdAt: pushed.createdAt,
    updatedAt: pushed.updatedAt
  });
  const serialized = JSON.stringify(emitted[0].payload);
  for (const sensitiveValue of ['private@example.com', 'password-secret', 'password-hash-secret', 'token-secret', 'OTP-SECRET-123456', 'otp-secret', 'csrf-secret', 'session-secret', 'session-id', 'must not escape', '/uploads/legacy-private.png']) {
    assert.equal(serialized.includes(sensitiveValue), false, sensitiveValue);
  }
  assert.equal(serialized.includes('emailNormalized'), false);
  assert.equal(serialized.includes('emailVerified'), false);
  assert.equal(serialized.includes('emailVerifiedAt'), false);
  assert.equal(serialized.includes('sessionVersion'), false);
  assert.deepEqual(res.redirects, [`/Events/${eventId}`]);
});
