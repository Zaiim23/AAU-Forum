'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const { safeLocalUrl, safeProfileHref } = require('../../public/js/safeNavigation');
const { toPublicConversation, toPublicUser } = require('../../services/publicDto');

const repositoryRoot = path.resolve(__dirname, '../..');
const id = '0123456789abcdef01234567';
const otherId = '0123456789abcdef01234568';
const privateKeys = ['email', 'emailNormalized', 'emailVerified', 'emailVerifiedAt', 'sessionVersion', 'sessionID', 'sessionId', 'sid', 'password', 'passwordHash', 'otpCode', 'otpHash', 'otpSecret', 'profilePic', 'arbitrary'];
const privateValueSentinels = ['private@example.com', '/uploads/legacy.png', 'password-secret', 'otp-secret', 'session-id', 'OTP-SECRET-123456'];
const malicious = {
  _id: id,
  username: 'Public Name',
  semester: 'Student',
  bio: 'Public bio',
  profilePic: '/uploads/legacy.png',
  email: 'private@example.com',
  emailNormalized: 'private@example.com',
  emailVerified: true,
  emailVerifiedAt: new Date(0),
  sessionVersion: 9,
  sessionID: 'session-id',
  password: 'password-secret',
  otpCode: 'OTP-SECRET-123456',
  otpSecret: 'otp-secret',
  arbitrary: 'not-trusted'
};

function assertNoPrivateInjectedContent(rendered) {
  for (const key of privateKeys) {
    assert.equal(rendered.includes(`${key}=`), false, key);
    assert.equal(rendered.includes(`${key}:`), false, key);
    assert.equal(rendered.includes(`"${key}"`), false, key);
    assert.equal(rendered.includes(`'${key}'`), false, key);
  }
  for (const value of privateValueSentinels) assert.equal(rendered.includes(value), false, value);
}

test('server-rendered comments + currentUser include only safe fields + shared default + escaping + no private injection', async () => {
  const rendered = await ejs.renderFile(path.join(repositoryRoot, 'views/partials/comments.ejs'), {
    item: { _id: id, comments: [{ _id: otherId, user: malicious, text: 'Visible comment', createdAt: new Date(0), emailNormalized: 'private@example.com', sessionVersion: 4 }] },
    type: 'post', redirectTo: `/post/${id}`, currentUser: toPublicUser(malicious), csrfToken: 'x', formatDate: () => 'today', safeProfileHref
  });

  assertNoPrivateInjectedContent(rendered);
  assert.ok(rendered.includes('Visible comment'));
  assert.ok(rendered.includes('Public Name'));
  assert.ok(rendered.includes('src="/images/default.png"'));
  assert.ok(rendered.includes('/images/default.png'));
  assert.equal(rendered.includes('Public bio'), false); // Bio isn’t required for comment rendering.
});

test('rendered comment + message username + message text are escaped + private injected data isn’t output', async () => {
  const commentsRendered = await ejs.renderFile(path.join(repositoryRoot, 'views/partials/comments.ejs'), {
    item: { _id: id, comments: [{ _id: otherId, user: { ...malicious, username: '<img src=x onerror=alert(1)> Public' }, text: '<script>alert(1)</script>' }] },
    type: 'post', redirectTo: `/post/${id}`, currentUser: null, csrfToken: 'x', formatDate: () => '', safeProfileHref
  });
  assert.ok(commentsRendered.includes('&lt;img src=x onerror=alert(1)&gt; Public'));
  assert.ok(commentsRendered.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(commentsRendered.includes('<img src=x onerror=alert(1)>'), false);
  assert.equal(commentsRendered.includes('<script>alert(1)</script>'), false);
  assertNoPrivateInjectedContent(commentsRendered);
});

test('server-rendered Messages + currentUser + recipients + senders + conversation lists + users exclude private + legacy fields', async () => {
  const conversation = toPublicConversation({
    _id: id,
    participants: [{ ...malicious, _id: id, username: 'Current' }, { ...malicious, _id: otherId, username: 'Recipient' }, null],
    messages: [{ _id: otherId, sender: malicious, text: 'Visible message', createdAt: new Date(0), emailNormalized: 'private@example.com', sessionVersion: 9 }],
    emailNormalized: 'private@example.com',
    sessionVersion: 4
  });
  const currentUser = toPublicUser({ ...malicious, _id: id, username: 'Current' });
  const rendered = await ejs.renderFile(path.join(repositoryRoot, 'views/Messages.ejs'), {
    currentUser,
    conversation,
    conversations: [conversation],
    users: [currentUser, conversation.participants[1], { ...malicious, _id: otherId, username: 'Injected' }].map(user => toPublicUser(user)).filter(Boolean),
    notifications: [], notificationCount: 0,
    error: null, csrfToken: 'x', formatDate: () => '', safeLocalUrl, safeProfileHref
  });

  assertNoPrivateInjectedContent(rendered);
  assert.ok(rendered.includes('Visible message'));
  assert.ok(rendered.includes('Recipient'));
  assert.ok(rendered.includes('src="/images/default.png"'));
});

test('shared rendered currentUser DTO + profile image policy preserve public fields + replace legacy profilePic + drop private props', () => {
  const currentUser = toPublicUser(malicious);
  assert.deepEqual(Object.keys(currentUser).sort(), ['_id', 'bio', 'profilePic', 'semester', 'username']);
  assert.equal(currentUser.username, 'Public Name');
  assert.equal(currentUser._id, id);
  assert.equal(currentUser.semester, 'Student');
  assert.equal(currentUser.bio, 'Public bio');
  assert.equal(currentUser.profilePic, '/images/default.png');
  assert.equal(currentUser.emailNormalized, undefined);
  assert.equal(currentUser.sessionVersion, undefined);
  assert.equal(JSON.stringify(currentUser).includes('private@example.com'), false);
  assert.equal(JSON.stringify(currentUser).includes('/uploads/legacy.png'), false);
});
