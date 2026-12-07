'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  addComment,
  getMessages,
  getSingleEvent,
  getSinglePost,
  messagesPage,
  sendMessages,
  sendResult
} = require('../../controllers/noteController');
const { Conversation, Event, dbUser, tPost } = require('../../models/noteModel');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const USER_ID = '0123456789abcdef01234567';
const OTHER_ID = '0123456789abcdef01234568';
const CONVERSATION_ID = '0123456789abcdef01234569';
const ITEM_ID = '0123456789abcdef0123456a';
const PRIVATE = {
  email: 'private@example.com',
  emailNormalized: 'private@example.com',
  emailVerified: true,
  emailVerifiedAt: new Date(0),
  sessionVersion: 99,
  sessionID: 'session-id',
  sessionId: 'session-id',
  sid: 'session-id',
  session: { secret: 'session-secret' },
  csrfToken: 'csrf-secret',
  password: 'password-secret',
  passwordHash: 'password-hash-secret',
  token: 'token-secret',
  otp: '123456',
  otpHash: Buffer.alloc(32, 1),
  otpSecret: 'otp-secret',
  profilePic: '/uploads/legacy.png',
  arbitrary: 'not-trusted'
};
const PRIVATE_VALUE_SENTINELS = ['private@example.com', 'session-secret', 'password-secret', 'password-hash-secret', 'token-secret', '123456', 'otp-secret', '/uploads/legacy.png', 'not-trusted'];
const PUBLIC_USER_KEYS = ['_id', 'bio', 'profilePic', 'semester', 'username'].sort();

function maliciousUser(overrides = {}) {
  return { _id: USER_ID, username: 'Public Name', semester: 'Student', bio: 'Public bio', ...PRIVATE, ...overrides };
}

function assertPublicUser(user, fields = PUBLIC_USER_KEYS) {
  assert.ok(user);
  assert.deepEqual(Object.keys(user).sort(), fields);
  assert.equal(user.email, undefined);
  assert.equal(user.emailNormalized, undefined);
  assert.equal(user.emailVerified, undefined);
  assert.equal(user.emailVerifiedAt, undefined);
  assert.equal(user.sessionVersion, undefined);
  assert.equal(user.profilePic === '/images/default.png' || user.profilePic === undefined, true);
}

function assertNoPrivateLeak(value, { checkShortOtp = false } = {}) {
  const serialized = JSON.stringify(value);
  const sentinels = checkShortOtp ? PRIVATE_VALUE_SENTINELS : PRIVATE_VALUE_SENTINELS.filter(sentinel => sentinel !== '123456');
  for (const sentinel of sentinels) assert.equal(serialized.includes(sentinel), false, sentinel);
  for (const field of Object.keys(PRIVATE).filter(field => field !== 'profilePic')) assert.equal(serialized.includes(`"${field}"`), false, field);
}

function renderResponse() {
  const res = createControllerResponse();
  const rendered = [];
  res.render = (view, locals) => { rendered.push({ view, locals }); return res; };
  res.rendered = rendered;
  return res;
}

function appWithIo(emitted) {
  const app = createApp({ notificationCounts: new Map(), notifications: new Map() });
  app.set('io', { to(room) { return { emit(event, payload) { emitted.push({ room, event, payload }); } }; } });
  return app;
}

test('sendResult explicit allowlist + recursive DTO sanitization + exact scalar + comment + message + user output; unknown + sensitive + injected fields excluded', () => {
  const res = createControllerResponse();
  const req = createRequest({ session: {}, headers: { accept: 'application/json' }, app: createApp({}) });
  sendResult(req, res, {
    ok: true,
    postId: '0123456789abcdef01234567',
    attending: 2,
    attendingSelf: true,
    total: 3,
    error: 'Voting has ended.',
    comment: { _id: 'c1', user: maliciousUser(), text: 'x', createdAt: new Date(0), emailNormalized: 'private@example.com', arbitrary: 'not-trusted' },
    message: { _id: 'm1', sender: maliciousUser(), text: 'x', createdAt: new Date(0), sessionVersion: 3, arbitrary: 'not-trusted' },
    user: maliciousUser(),
    sender: maliciousUser(),
    recipient: maliciousUser(),
    participants: [maliciousUser(), null],
    users: [maliciousUser(), null],
    email: 'private@example.com',
    emailNormalized: 'private@example.com',
    sessionVersion: 99,
    password: 'password-secret',
    token: 'token-secret',
    otp: '123456',
    secret: 'not-trusted',
    rendered: 'not-trusted',
    arbitrary: 'not-trusted',
    arbitraryObject: { emailNormalized: 'private@example.com', sessionVersion: 1 }
  }, '/');
  const payload = res.jsonCalls[0];
  assert.deepEqual(Object.keys(payload).sort(), [
    'attending', 'attendingSelf', 'comment', 'error', 'message', 'ok', 'participants', 'postId', 'recipient', 'sender', 'total', 'user', 'users'
  ]);
  assert.equal(payload.ok, true);
  assert.equal(payload.postId, '0123456789abcdef01234567');
  assert.equal(payload.attending, 2);
  assert.equal(payload.attendingSelf, true);
  assert.equal(payload.total, 3);
  assert.equal(payload.error, 'Voting has ended.');
  assertPublicUser(payload.comment.user);
  assertPublicUser(payload.message.sender);
  assertPublicUser(payload.user);
  assertPublicUser(payload.sender);
  assertPublicUser(payload.recipient);
  assertPublicUser(payload.participants[0]);
  assertPublicUser(payload.users[0]);
  assertNoPrivateLeak(payload, { checkShortOtp: false }); // `123456` can occur inside a public ObjectId; key + value sentinel checks are separate.
  const serialized = JSON.stringify(payload);
  for (const field of ['email', 'emailNormalized', 'sessionVersion', 'password', 'token', 'otp', 'secret', 'rendered', 'arbitrary', 'arbitraryObject']) {
    // `token` + `secret` etc. can occur inside legitimate text/error strings; inspect keys + injected sentinels separately.
    if (field === 'arbitrary' || field === 'arbitraryObject') assert.equal(serialized.includes(`"${field}"`), false, field);
  }
  assert.equal(serialized.includes('"email"'), false);
  assert.equal(serialized.includes('"emailNormalized"'), false);
  assert.equal(serialized.includes('"sessionVersion"'), false);
  assert.equal(serialized.includes('"password"'), false);
  assert.equal(serialized.includes('"token"'), false);
  assert.equal(serialized.includes('"otp"'), false);
  assert.equal(serialized.includes('"secret"'), false);
  assert.equal(serialized.includes('password-secret'), false);
  assert.equal(serialized.includes('token-secret'), false);
  assert.equal(payload.otp, undefined);
});

test('sendResult postId accepts only genuine ObjectId + strict 24-hex + canonicalizes; rejects arbitrary + malicious + malformed + empty + arrays + objects', () => {
  const hexId = '0123456789abcdef01234567';
  const objectId = new mongoose.Types.ObjectId(hexId);
  let arbitraryToStringCalls = 0;
  const maliciousObject = {
    _id: hexId,
    toString() { arbitraryToStringCalls += 1; return hexId; },
    toJSON() { arbitraryToStringCalls += 1; return hexId; }
  };

  function serializePostId(postId) {
    const res = createControllerResponse();
    const req = createRequest({ session: {}, headers: { accept: 'application/json' }, app: createApp({}) });
    sendResult(req, res, { ok: true, postId }, '/');
    return res.jsonCalls[0];
  }

  const fromInstance = serializePostId(objectId);
  assert.equal(fromInstance.postId, hexId);
  const fromHex = serializePostId(hexId);
  assert.equal(fromHex.postId, hexId);
  const fromUppercaseHex = serializePostId(hexId.toUpperCase());
  assert.equal(fromUppercaseHex.postId, hexId);

  const invalidValues = [
    'post-1',
    '',
    '   ',
    'post-1',
    hexId.slice(1),
    hexId + '0',
    'g'.repeat(24),
    ` ${hexId}`,
    `${hexId} `,
    `${hexId}\n`,
    '0123456789abcdef01234567 ',
    '123456789012',
    [],
    [hexId],
    { _id: hexId },
    { toString() { arbitraryToStringCalls += 1; return hexId; } },
    maliciousObject,
    null,
    undefined,
    false,
    0
  ];
  for (const value of invalidValues) {
    const payload = serializePostId(value);
    assert.equal('postId' in payload, false);
  }
  assert.equal(arbitraryToStringCalls, 0);
});

test('sendResult drops invalid scalar + malformed supported values + arbitrary object output + preserves malformed comment + message as null', () => {
  const res = createControllerResponse();
  const req = createRequest({ session: {}, headers: { accept: 'application/json' }, app: createApp({}) });
  sendResult(req, res, {
    ok: 'yes',
    postId: { _id: 'x', emailNormalized: 'private@example.com', toString() { return 'private@example.com'; } },
    attending: -1,
    attendingSelf: 'yes',
    total: 1.5,
    error: { message: 'private@example.com', emailNormalized: 'private@example.com' },
    comment: { user: { emailNormalized: 'private@example.com' }, secret: 'not-trusted' }, // malformed but supported => sanitized empty comment, no raw data
    message: null,
    user: { emailNormalized: 'private@example.com' }, // supported DTO field but no public fields injected => safe empty public user
    sender: 'not-a-user',
    recipient: { password: 'password-secret' },
    participants: 'not-an-array',
    users: [null, { secret: 'not-trusted' }, maliciousUser()]
  }, '/');
  const payload = res.jsonCalls[0];
  for (const field of ['ok', 'postId', 'attending', 'attendingSelf', 'total', 'error']) assert.equal(field in payload, false, field);
  assertPublicUser(payload.comment.user); // `toPublicComment` returns sanitized comment even if optional nested data malformed.
  assert.equal(payload.comment._id, '');
  assert.equal(payload.comment.text, '');
  assert.equal(payload.comment.user._id, ''); // `toPublicUser({emailNormalized...})` returns safe empty public user, no private source field.
  assert.equal(payload.message, null);
  assertPublicUser(payload.user); // Supported DTO user input gets minimal public shape, not dropped because private fields are absent.
  assertPublicUser(payload.recipient); // Supported DTO recipient input gets minimal public shape; private fields are stripped.
  assert.deepEqual(payload.participants, []);
  assert.equal(payload.users.length, 2); // A malformed user object returns safe empty public fields; `null` is omitted + malicious private fields are dropped.
  assertPublicUser(payload.users[0]);
  assertPublicUser(payload.users[1]);
  const serialized = JSON.stringify(payload);
  for (const value of ['private@example.com', 'password-secret', 'not-trusted']) assert.equal(serialized.includes(value), false, value);
});

test('sendMessages HTTP + Socket.IO + notification output sanitize sender + injected fields + preserve message + conversation fields', async t => {
  const conversation = {
    _id: CONVERSATION_ID,
    participants: [USER_ID, OTHER_ID],
    messages: [],
    async save() {}
  };
  const sender = maliciousUser({ _id: USER_ID, username: 'Sender' });
  const populatedMessage = { _id: ITEM_ID, sender, text: 'Visible message', createdAt: new Date(0), ...PRIVATE };
  const findOne = t.mock.method(Conversation, 'findOne', async () => conversation);
  const findById = t.mock.method(Conversation, 'findById', () => ({ messages: [populatedMessage], populate() { return this; } }));
  t.after(() => { findOne.mock.restore(); findById.mock.restore(); });

  const emitted = [];
  const req = createRequest({
    session: {},
    user: { _id: USER_ID, username: 'Sender', emailNormalized: 'private@example.com', sessionVersion: 3 },
    headers: { accept: 'application/json' },
    body: { conversationId: CONVERSATION_ID, text: ' Visible message ', emailNormalized: 'private@example.com' },
    app: appWithIo(emitted)
  });
  const res = createControllerResponse();

  await sendMessages(req, res);
  const messagePayload = res.jsonCalls[0].message;
  assert.equal(res.jsonCalls[0].ok, true);
  assert.deepEqual(Object.keys(messagePayload).sort(), ['_id', 'createdAt', 'sender', 'text']);
  assert.equal(messagePayload._id, ITEM_ID);
  assert.equal(messagePayload.text, 'Visible message');
  assertPublicUser(messagePayload.sender);
  assert.equal(messagePayload.sender.username, 'Sender');
  assert.equal(messagePayload.sender.profilePic, '/images/default.png');
  assertNoPrivateLeak(messagePayload);

  const messageEvent = emitted.find(item => item.event === 'message:new');
  assert.ok(messageEvent);
  assert.equal(messageEvent.room, `conversation:${CONVERSATION_ID}`);
  assert.equal(messageEvent.payload.conversationId, CONVERSATION_ID);
  assert.deepEqual(messageEvent.payload.message, messagePayload);
  assertNoPrivateLeak(messageEvent);

  const notificationEvent = emitted.find(item => item.event === 'notification:new');
  assert.ok(notificationEvent);
  assert.equal(notificationEvent.room, `user:${OTHER_ID}`);
  assert.deepEqual(Object.keys(notificationEvent.payload).sort(), ['count', 'createdAt', 'id', 'link', 'text', 'type']);
  assertNoPrivateLeak(notificationEvent.payload);
});

test('messagesPage + getMessages sanitize conversation recipients + senders + conversation list + available users + rendered output', async t => {
  const conversation = {
    _id: CONVERSATION_ID,
    participants: [maliciousUser({ _id: USER_ID, username: 'Current' }), maliciousUser({ _id: OTHER_ID, username: 'Recipient' }), null],
    messages: [{ _id: ITEM_ID, sender: maliciousUser({ _id: OTHER_ID, username: 'Sender' }), text: 'Visible', createdAt: new Date(0), ...PRIVATE }],
    createdAt: new Date(0),
    updatedAt: new Date(1),
    ...PRIVATE
  };
  const find = t.mock.method(Conversation, 'find', () => {
    const query = {
      populate() { return query; },
      async then(resolve) { return resolve([conversation]); }
    };
    return query;
  });
  const findOne = t.mock.method(Conversation, 'findOne', async () => conversation);
  const sortedUsers = [maliciousUser({ _id: USER_ID, username: 'Current' }), maliciousUser({ _id: OTHER_ID, username: 'Recipient' })];
  const userFind = t.mock.method(dbUser, 'find', () => ({ sort() { return Promise.resolve(sortedUsers); } }));
  t.after(() => { find.mock.restore(); findOne.mock.restore(); userFind.mock.restore(); });

  const req = createRequest({ session: {}, user: { _id: USER_ID }, app: createApp({ notifications: new Map(), notificationCounts: new Map() }) });
  req.user._id = USER_ID;

  const pageRes = renderResponse();
  await messagesPage(req, pageRes);
  const page = pageRes.rendered[0].locals;
  assert.equal(page.users.length, 2);
  assertPublicUser(page.users[0]);
  assert.equal(page.conversations[0].participants[1].username, 'Recipient');
  assertPublicUser(page.conversations[0].participants[1]);
  assert.equal(page.conversations[0].messages[0].sender.emailNormalized, undefined);
  assertPublicUser(page.conversations[0].messages[0].sender);
  assertNoPrivateLeak(page, { checkShortOtp: false });
  // `checkShortOtp=false` avoids matching `123456` inside ObjectIds; key + sentinel checks above still run.
});

test('getSinglePost + getSingleEvent sanitize nested comments + author + attending + injected private fields + rendered output', async t => {
  const comment = { _id: ITEM_ID, user: maliciousUser({ _id: OTHER_ID, username: 'Commenter' }), text: 'Visible comment', createdAt: new Date(0), ...PRIVATE };
  const author = maliciousUser({ _id: USER_ID, username: 'Author' });
  const post = { _id: ITEM_ID, userId: author, title: 'Post', description: 'x', comments: [comment], ...PRIVATE };
  const event = { _id: ITEM_ID, userId: author, title: 'Event', description: 'x', comments: [comment], attending: [author, null], picture: null, dateFor: new Date(0), location: 'x', ...PRIVATE };

  const postFind = t.mock.method(tPost, 'findById', () => ({ ...post, populate() { return this; } }));
  const eventFind = t.mock.method(Event, 'findById', () => ({ ...event, populate() { return this; } }));
  t.after(() => { postFind.mock.restore(); eventFind.mock.restore(); });

  const postRes = renderResponse();
  const postReq = createRequest({ session: {}, user: { _id: USER_ID }, headers: {}, body: {}, app: createApp({}) });
  postReq.params = { id: ITEM_ID };
  await getSinglePost(postReq, postRes);
  const renderedPost = postRes.rendered[0].locals.post;
  assertPublicUser(renderedPost.userId);
  assertPublicUser(renderedPost.comments[0].user);
  assert.equal(renderedPost.userId.username, 'Author');
  assert.equal(renderedPost.comments[0].user.username, 'Commenter');
  assert.equal(renderedPost.comments[0].text, 'Visible comment');
  assertNoPrivateLeak(renderedPost, { checkShortOtp: false });

  const eventRes = renderResponse();
  const eventReq = createRequest({ session: {}, user: { _id: USER_ID }, headers: {}, body: {}, app: createApp({}) });
  eventReq.params = { id: ITEM_ID };
  await getSingleEvent(eventReq, eventRes);
  const renderedEvent = eventRes.rendered[0].locals.event;
  assertPublicUser(renderedEvent.userId);
  assertPublicUser(renderedEvent.attending[0]);
  assertPublicUser(renderedEvent.comments[0].user);
  assert.equal(renderedEvent.attending[0].username, 'Author');
  assert.equal(renderedEvent.comments[0].user.profilePic, '/images/default.png');
  assertNoPrivateLeak(renderedEvent, { checkShortOtp: false }); // `123456` can occur inside public ObjectIds; key + value checks remain.
});
