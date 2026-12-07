'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_PROFILE_IMAGE,
  toPublicComment,
  toPublicConversation,
  toPublicEvent,
  toPublicMessage,
  toPublicNotification,
  toPublicPoll,
  toPublicPost,
  toPublicUser
} = require('../../services/publicDto');

const PUBLIC_USER_FIELDS = ['_id', 'bio', 'profilePic', 'semester', 'username'];
const SENSITIVE_FIELDS = [
  'email',
  'emailNormalized',
  'emailVerified',
  'emailVerifiedAt',
  'sessionVersion',
  'session',
  'sessionId',
  'sessionID',
  'sid',
  'csrfToken',
  'token',
  'tokens',
  'password',
  'passwordHash',
  'passwd',
  'pass',
  'secret',
  'otp',
  'otpCode',
  'otpHash',
  'otpSecret',
  'render',
  'rendered',
  'arbitrary'
];
const SENSITIVE_VALUES = [
  'private@example.com',
  'password-secret',
  'session-secret',
  'otp-secret',
  'OTP-SECRET-123456',
  'session-id',
  'csrf-secret',
  '/uploads/legacy.png',
  'javascript:alert(1)',
  'https://evil.example/image.png',
  'not-trusted'
];

function maliciousUser(overrides = {}) {
  return {
    _id: { toString() { return '0123456789abcdef01234567'; } },
    username: 'Public Name',
    name: 'Public Name',
    displayName: 'Public Name',
    semester: 'Student',
    bio: 'Public bio',
    profilePic: '/uploads/legacy.png',
    email: 'private@example.com',
    emailNormalized: 'private@example.com',
    emailVerified: true,
    emailVerifiedAt: new Date(0),
    sessionVersion: 99,
    session: { sessionID: 'session-id', secret: 'session-secret' },
    sessionId: 'session-id',
    sessionID: 'session-id',
    sid: 'session-id',
    csrfToken: 'csrf-secret',
    token: 'token-secret',
    tokens: ['token-secret'],
    password: 'password-secret',
    passwordHash: 'password-hash-secret',
    otp: 'OTP-SECRET-123456',
    otpCode: 'OTP-SECRET-123456',
    otpHash: Buffer.alloc(32, 1),
    otpSecret: 'otp-secret',
    rendered: 'not-trusted',
    arbitrary: 'not-trusted',
    ...overrides
  };
}

function assertNoSensitiveFields(value) {
  const serialized = JSON.stringify(value);
  for (const field of SENSITIVE_FIELDS) assert.equal(serialized.includes(`"${field}"`), false, field);
  for (const secret of SENSITIVE_VALUES) assert.equal(serialized.includes(secret), false, secret);
  assert.equal(serialized.includes('token-secret'), false);
  assert.equal(serialized.includes('password-hash-secret'), false);
  assert.equal(serialized.includes('password-secret'), false);
}

test('toPublicUser explicit minimal allowlist + safe public fields + shared default profile image', () => {
  const result = toPublicUser(maliciousUser());
  assert.deepEqual(Object.keys(result).sort(), PUBLIC_USER_FIELDS);
  assert.equal(result._id, '0123456789abcdef01234567');
  assert.equal(result.username, 'Public Name');
  assert.equal(result.semester, 'Student');
  assert.equal(result.bio, 'Public bio');
  assert.equal(result.profilePic, DEFAULT_PROFILE_IMAGE);
  assert.equal(result.profilePic, '/images/default.png');
  assertNoSensitiveFields(result);
});

test('toPublicUser recursively sanitizes arrays + nested Mongoose-like objects + toObject output + aliases', () => {
  const nested = maliciousUser({ _id: 'nested-user', username: 'Nested' });
  const result = toPublicUser([nested, null, undefined, 'not-a-user', { toObject() { return maliciousUser({ _id: 'mongoose', username: 'Mongoose' }); } }]);
  assert.equal(Array.isArray(result), true);
  assert.equal(result.length, 5);
  assert.equal(result[0].username, 'Nested');
  assert.equal(result[0]._id, 'nested-user');
  assert.equal(result[0].emailNormalized, undefined);
  assert.equal(result[1], null);
  assert.equal(result[2], null);
  assert.equal(result[3], null);
  assert.equal(result[4].username, 'Mongoose');
  assertNoSensitiveFields(result.filter(Boolean));

  const aliased = toPublicUser(maliciousUser({ username: '', name: 'Name fallback', displayName: 'Display fallback' }));
  assert.equal(aliased.username, 'Name fallback');
});

test('nested or missing user objects are safe + public fields aren’t invented', () => {
  for (const value of [null, undefined, false, true, 0, 1, 'private@example.com', [], () => maliciousUser(), { _id: null, username: null }]) {
    const result = toPublicUser(value);
    if (Array.isArray(value)) continue;
    if (value && typeof value === 'object') {
      assert.deepEqual(result, { _id: '', username: '', semester: '', bio: '', profilePic: DEFAULT_PROFILE_IMAGE });
    } else assert.equal(result, null);
  }

  assert.deepEqual(toPublicUser({ username: 'Name only' }), { _id: '', username: 'Name only', semester: '', bio: '', profilePic: DEFAULT_PROFILE_IMAGE });
});

test('comment DTO sanitizes populated + nested author recursively + preserves rendered fields + hides injected private data', () => {
  const result = toPublicComment({
    _id: 'comment-1',
    user: maliciousUser(),
    author: maliciousUser({ _id: 'ignored-author' }),
    sender: maliciousUser({ _id: 'ignored-sender' }),
    text: 'Visible comment',
    createdAt: new Date(0),
    updatedAt: new Date(1),
    emailNormalized: 'private@example.com',
    sessionVersion: 5,
    privateField: 'not-trusted'
  });
  assert.deepEqual(result, {
    _id: 'comment-1',
    user: { _id: '0123456789abcdef01234567', username: 'Public Name', semester: 'Student', bio: 'Public bio', profilePic: DEFAULT_PROFILE_IMAGE },
    text: 'Visible comment',
    createdAt: new Date(0),
    updatedAt: new Date(1)
  });
  assertNoSensitiveFields(result);
  assert.equal(JSON.stringify(result).includes('ignored-author'), false);

  assert.deepEqual(toPublicComment({}).user, null);
  assert.equal(toPublicComment({ user: null }).user, null);
  assert.equal(toPublicComment(null), null);
  assert.equal(toPublicComment(undefined), null);
});

test('message + conversation DTO sanitize senders + recipients + sender + messages recursively + preserve public conversation fields', () => {
  const sender = maliciousUser({ _id: 'sender-id', username: 'Sender' });
  const recipient = maliciousUser({ _id: 'recipient-id', username: 'Recipient' });
  const conversation = {
    _id: 'conversation-1',
    participants: [sender, recipient, null, maliciousUser({ _id: 'recipient-2', email: 'private@example.com' })],
    messages: [
      { _id: 'message-1', sender, text: 'Hello', createdAt: new Date(0), emailNormalized: 'private@example.com', senderSecret: 'not-trusted' },
      null,
      { sender: maliciousUser({ _id: 'nested-sender', sessionVersion: 4 }), text: 'Second', createdAt: new Date(1), user: maliciousUser() }
    ],
    createdAt: new Date(0),
    updatedAt: new Date(1),
    emailNormalized: 'private@example.com',
    sessionVersion: 2,
    secret: 'not-trusted'
  };
  const result = toPublicConversation(conversation);
  assert.equal(result._id, 'conversation-1');
  assert.equal(result.participants.length, 4);
  assert.equal(result.participants[0].username, 'Sender');
  assert.equal(result.participants[0].emailNormalized, undefined);
  assert.equal(result.participants[0].profilePic, DEFAULT_PROFILE_IMAGE);
  assert.equal(result.participants[1].username, 'Recipient');
  assert.equal(result.participants[3].email, undefined);
  assert.equal(result.messages.length, 2); // Null nested messages are omitted safely.
  assert.equal(result.messages[0].sender.username, 'Sender');
  assert.equal(result.messages[0].sender.sessionVersion, undefined);
  assert.equal(result.messages[1].sender.username, 'Public Name');
  assert.equal(result.messages[1].sender.arbitrary, undefined);
  assertNoSensitiveFields(result);

  const message = toPublicMessage({ _id: 'm1', sender, text: 'x', createdAt: new Date(0), user: recipient, recipient, email: 'private@example.com' });
  assert.deepEqual(Object.keys(message).sort(), ['_id', 'createdAt', 'sender', 'text']);
  assert.equal(message.sender._id, 'sender-id');
  assertNoSensitiveFields(message);

  assert.deepEqual(toPublicConversation({ participants: null, messages: null }).participants, []);
  assert.deepEqual(toPublicConversation({ participants: null, messages: null }).messages, []);
  assert.equal(toPublicMessage(null), null);
  assert.equal(toPublicMessage({ sender: null }).sender, null);
});

test('post + event + poll serializers recursively sanitize author + attendee + answered + comment user objects', () => {
  const user = maliciousUser();
  const comment = { _id: 'c1', user, text: 'x', createdAt: new Date(0) };
  const post = toPublicPost({ _id: 'p1', userId: user, title: 'Post', description: 'x', comments: [comment], emailNormalized: 'private@example.com' });
  const event = toPublicEvent({ _id: 'e1', userId: user, title: 'Event', description: 'x', comments: [comment], attending: [user, null], picture: '/uploads/generated.jpg' });
  const poll = toPublicPoll({ _id: 'poll1', userId: user, title: 'Poll', answers: [{ _id: 'a1', answer: 'Yes', answered: [user, null], emailNormalized: 'private@example.com' }] });

  assert.equal(post.userId.emailNormalized, undefined);
  assert.equal(post.comments[0].user.emailNormalized, undefined);
  assert.equal(post.comments[0].user.profilePic, DEFAULT_PROFILE_IMAGE);
  assert.equal(event.userId.sessionVersion, undefined);
  assert.equal(event.attending[0].emailNormalized, undefined);
  assert.equal(event.comments[0].user.sessionVersion, undefined);
  assert.equal(poll.userId.emailNormalized, undefined);
  assert.equal(poll.answers[0].answered[0].emailNormalized, undefined);
  assertNoSensitiveFields(post.userId);
  assertNoSensitiveFields(post.comments[0].user);
  assertNoSensitiveFields(event.userId);
  assertNoSensitiveFields(event.attending[0]);
  assertNoSensitiveFields(event.comments[0].user);
  assertNoSensitiveFields(poll.userId);
  assertNoSensitiveFields(poll.answers[0].answered[0]);
});

test('notification DTO explicit allowlist + safe local links + count + recursive injected-user stripping + missing malformed safety', () => {
  const result = toPublicNotification({
    id: 'notification-1',
    type: 'comment',
    text: 'Visible',
    link: '/post/0123456789abcdef01234567',
    createdAt: new Date(0),
    count: 3,
    user: maliciousUser(),
    sender: maliciousUser(),
    recipient: maliciousUser(),
    emailNormalized: 'private@example.com',
    sessionVersion: 1,
    otp: '123456',
    secret: 'not-trusted'
  });
  assert.deepEqual(result, { id: 'notification-1', type: 'comment', text: 'Visible', link: '/post/0123456789abcdef01234567', createdAt: new Date(0), count: 3 });
  assertNoSensitiveFields(result);

  for (const link of ['javascript:alert(1)', 'https://evil.example', '//evil.example', ' /post/x', '/post/x\n', null, {}, '']) {
    assert.equal(toPublicNotification({ link }).link, '#');
  }
  assert.equal(toPublicNotification({ link: 'javascript:alert(1)' }).link, '#');
  assert.equal(toPublicNotification({ link: 'https://evil.example' }).link, '#');
  assert.equal(toPublicNotification({ link: ' /post/x' }).link, '#');
  assert.equal(toPublicNotification({ link: '#' }).link, '#');
  assert.equal(toPublicNotification({ link: '/post/x' }).link, '/post/x');
  assert.equal(toPublicNotification(null), null);
  assert.equal(toPublicNotification({ count: -1 }).count, undefined);
  assert.equal(toPublicNotification({ count: 1.5 }).count, undefined);
});

test('sensitive property injection can’t override allowlisted output + legacy profilePic variants never render + no prototype pollution', () => {
  const values = ['/uploads/legacy.png', 'javascript:alert(1)', 'https://evil.example/a.png', 'data:image/svg+xml,<svg>', '../../etc/passwd', '', null, { toString() { return '/uploads/legacy.png'; } }];
  for (const profilePic of values) assert.equal(toPublicUser(maliciousUser({ profilePic })).profilePic, DEFAULT_PROFILE_IMAGE);

  const poisoned = maliciousUser();
  Object.defineProperty(poisoned, '__proto__', { value: { emailNormalized: 'private@example.com' }, enumerable: true });
  const result = toPublicUser(poisoned);
  assert.equal(result.emailNormalized, undefined);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assertNoSensitiveFields(result);
});
