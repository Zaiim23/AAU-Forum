'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { tPost, dbUser, Conversation, Event, Poll } = require('../../models/noteModel');

const USER_ID = '0123456789abcdef01234567';
const OTHER_USER_ID = '0123456789abcdef01234568';

async function expectValidationError(document, field) {
  await assert.rejects(
    document.validate(),
    error => {
      assert.ok(error instanceof mongoose.Error.ValidationError);
      assert.ok(error.errors[field], `Expected validation error for ${field}`);
      return true;
    }
  );
}

test('dbUser requires username and semester; email is optional for legacy documents', async () => {
  for (const missingField of ['username', 'semester']) {
    const value = {
      Userid: 'test-user',
      emailNormalized: 'user@example.com',
      username: 'Test User',
      semester: '1st semester student'
    };
    delete value[missingField];
    const user = new dbUser(value);
    await expectValidationError(user, missingField);
  }

  const legacy = new dbUser({ username: 'Test User', semester: '1st semester student' });
  await assert.doesNotReject(legacy.validate());
  assert.equal(legacy.emailNormalized, undefined);
});

test('dbUser rejects empty required strings', async () => {
  const user = new dbUser({ username: '', semester: '  ' });
  await assert.rejects(user.validate(), error => {
    assert.ok(error instanceof mongoose.Error.ValidationError);
    assert.ok(error.errors.username);
    assert.ok(error.errors.semester);
    return true;
  });
});

test('dbUser trims strings, applies defaults and enforces bio maxlength', async () => {
  const user = new dbUser({
    emailNormalized: '  USER@Example.COM  ',
    username: '  Test User  ',
    semester: '  Student  ',
    bio: ` ${'x'.repeat(501)} `
  });

  await expectValidationError(user, 'bio');
  assert.equal(user.emailNormalized, 'user@example.com');
  assert.equal(user.username, 'Test User');
  assert.equal(user.semester, 'Student');
  assert.equal(user.profilePic, null);
  assert.equal(user.bio.trim().length, 501);

  const valid = new dbUser({ username: 'Test', semester: 'Student' });
  await assert.doesNotReject(valid.validate());
  assert.equal(valid.profilePic, null);
  assert.equal(valid.bio, '');

  const validWithBio = new dbUser({ username: 'Test', semester: 'Student', bio: '  Hello there  ' });
  await assert.doesNotReject(validWithBio.validate());
  assert.equal(validWithBio.bio, 'Hello there');
});

test('emailNormalized schema options normalize email and allow legacy missing or empty values', async () => {
  const path = dbUser.schema.path('emailNormalized');
  assert.equal(path.instance, 'String');
  assert.equal(path.options.trim, true);
  assert.equal(path.options.lowercase, true);
  assert.equal(path.options.maxlength, 254);
  assert.equal(path.options.required, undefined);
  assert.equal(path.options.unique, undefined);

  for (const emailNormalized of [undefined, null, '', '   ']) {
    const user = new dbUser({ emailNormalized, username: 'Test', semester: 'Student' });
    await assert.doesNotReject(user.validate());
    assert.ok(user.emailNormalized === undefined || user.emailNormalized === null || user.emailNormalized === '');
  }

  const user = new dbUser({ emailNormalized: '  USER@Example.COM  ', username: 'Test', semester: 'Student' });
  await assert.doesNotReject(user.validate());
  assert.equal(user.emailNormalized, 'user@example.com');
});

test('emailNormalized accepts valid email addresses using emailDelivery syntax rules', async () => {
  const validEmails = [
    'user@example.com',
    'user+tag@example.com',
    'first.last@sub.example.co',
    'USER@EXAMPLE.COM',
    'a@example.com',
    'a@example.c',
    'a@example.123',
    `${'a'.repeat(64)}@example.com`,
    `a@${'b'.repeat(63)}.com`,
    `a@b.${'c'.repeat(63)}`,
    'a@example-name.com',
    'a@example.name-com',
    'a!#$%&\'*+/=?^_`{|}~@example.com'
  ];

  for (const emailNormalized of validEmails) {
    const user = new dbUser({ emailNormalized, username: 'Test', semester: 'Student' });
    await assert.doesNotReject(user.validate());
  }
});

test('emailNormalized rejects invalid non-empty email addresses using emailDelivery syntax rules', async () => {
  const invalidEmails = [
    'abc',
    'not-an-email',
    'user@',
    '@example.com',
    'user@example',
    'user@example.',
    'user@.com',
    'user@example..com',
    'user@-example.com',
    'user@example-.com',
    'user@example .com',
    'user name@example.com',
    'user@@example.com',
    'user@example.com@example.com',
    'user@example.com\r\nBcc:x@example.com',
    `${'a'.repeat(65)}@example.com`,
    `a@${'b'.repeat(254)}.com`,
    `${'a'.repeat(244)}@example.com`,
    `user@${'a'.repeat(254)}.com`
  ];

  for (const emailNormalized of invalidEmails) {
    const user = new dbUser({ emailNormalized, username: 'Test', semester: 'Student' });
    await expectValidationError(user, 'emailNormalized');
  }
});

test('partial unique email index excludes missing, null and empty strings', () => {
  const emailIndex = dbUser.schema.indexes().find(([fields]) => fields.emailNormalized === 1);
  assert.ok(emailIndex);

  const [fields, options] = emailIndex;
  assert.deepEqual(fields, { emailNormalized: 1 });
  assert.equal(options.unique, true);
  assert.deepEqual(options.partialFilterExpression, {
    emailNormalized: { $exists: true, $type: 'string', $gt: '' }
  });
  assert.equal(options.partialFilterExpression.emailNormalized.$exists, true);
  assert.equal(options.partialFilterExpression.emailNormalized.$type, 'string');
  assert.equal(options.partialFilterExpression.emailNormalized.$gt, '');
});

test('emailVerified defaults false and is required boolean', async () => {
  const user = new dbUser({ username: 'Test', semester: 'Student' });
  await assert.doesNotReject(user.validate());
  assert.equal(user.emailVerified, false);
  assert.equal(dbUser.schema.path('emailVerified').instance, 'Boolean');
  assert.equal(dbUser.schema.path('emailVerified').options.required, true);
  assert.equal(dbUser.schema.path('emailVerified').options.default, false);

  const verified = new dbUser({ emailVerified: true, username: 'Test', semester: 'Student' });
  await assert.doesNotReject(verified.validate());
  assert.equal(verified.emailVerified, true);

  await expectValidationError(new dbUser({ emailVerified: null, username: 'Test', semester: 'Student' }), 'emailVerified');
});

test('emailVerifiedAt defaults null and accepts valid dates or null', async () => {
  const user = new dbUser({ username: 'Test', semester: 'Student' });
  await assert.doesNotReject(user.validate());
  assert.equal(user.emailVerifiedAt, null);
  assert.equal(dbUser.schema.path('emailVerifiedAt').instance, 'Date');
  assert.equal(dbUser.schema.path('emailVerifiedAt').options.required, undefined);
  assert.equal(dbUser.schema.path('emailVerifiedAt').options.default, null);

  const date = new Date('2026-01-01T00:00:00.000Z');
  const verified = new dbUser({ emailVerifiedAt: date, username: 'Test', semester: 'Student' });
  await assert.doesNotReject(verified.validate());
  assert.equal(verified.emailVerifiedAt.toISOString(), date.toISOString());

  const nullable = new dbUser({ emailVerifiedAt: null, username: 'Test', semester: 'Student' });
  await assert.doesNotReject(nullable.validate());
  assert.equal(nullable.emailVerifiedAt, null);

  await expectValidationError(new dbUser({ emailVerifiedAt: 'not-a-date', username: 'Test', semester: 'Student' }), 'emailVerifiedAt');
});

test('sessionVersion defaults 0 and requires non-negative safe integer', async () => {
  const user = new dbUser({ username: 'Test', semester: 'Student' });
  await assert.doesNotReject(user.validate());
  assert.equal(user.sessionVersion, 0);
  assert.equal(dbUser.schema.path('sessionVersion').instance, 'Number');
  assert.equal(dbUser.schema.path('sessionVersion').options.required, true);
  assert.equal(dbUser.schema.path('sessionVersion').options.default, 0);
  assert.equal(dbUser.schema.path('sessionVersion').options.min, 0);

  const valid = new dbUser({ sessionVersion: 3, username: 'Test', semester: 'Student' });
  await assert.doesNotReject(valid.validate());
  assert.equal(valid.sessionVersion, 3);

  const validMax = new dbUser({ sessionVersion: Number.MAX_SAFE_INTEGER, username: 'Test', semester: 'Student' });
  await assert.doesNotReject(validMax.validate());
  assert.equal(validMax.sessionVersion, Number.MAX_SAFE_INTEGER);

  for (const sessionVersion of [-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 'not-a-number', null]) {
    await assert.rejects(
      new dbUser({ sessionVersion, username: 'Test', semester: 'Student' }).validate(),
      error => {
        assert.ok(error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError);
        return true;
      }
    );
  }
});

test('dbUser has no Userid schema path; legacy unknown values do not imply email authentication', async () => {
  assert.equal(dbUser.schema.path('Userid'), undefined);
  assert.ok(!('Userid' in dbUser.schema.paths));

  const legacy = new dbUser({ Userid: 'legacy-user', username: 'Test', semester: 'Student' });
  await assert.doesNotReject(legacy.validate());
  assert.equal(legacy.emailNormalized, undefined);
  assert.equal(legacy.emailVerified, false);
  assert.equal(legacy.emailVerifiedAt, null);

  assert.equal(dbUser.schema.path('password'), undefined);
  assert.equal(dbUser.schema.path('Password'), undefined);
  assert.ok(!('password' in dbUser.schema.paths));
});

test('new email-registered user passes actual Mongoose validation without Userid', async () => {
  const user = new dbUser({
    emailNormalized: 'user@example.com',
    emailVerified: false,
    emailVerifiedAt: null,
    sessionVersion: 0,
    username: 'Test User',
    semester: 'Student'
  });

  await assert.doesNotReject(user.validate());
  assert.ok(user._id instanceof mongoose.Types.ObjectId);
  assert.equal(user.emailNormalized, 'user@example.com');
  assert.equal(user.emailVerified, false);
  assert.equal(user.emailVerifiedAt, null);
  assert.equal(user.sessionVersion, 0);
  assert.equal(user.username, 'Test User');
  assert.equal(user.semester, 'Student');
  assert.equal(user.Userid, undefined);
  assert.equal(user.profilePic, null);
  assert.equal(user.bio, '');
});

test('dbUser _id remains an ObjectId', () => {
  assert.equal(dbUser.schema.path('_id').instance, 'ObjectId');
});

test('existing profile fields retain current behavior', async () => {
  const user = new dbUser({
    username: '  Test User  ',
    semester: '  Student  ',
    profilePic: '/uploads/example.png',
    bio: '  Hello there  '
  });

  await assert.doesNotReject(user.validate());
  assert.equal(user.username, 'Test User');
  assert.equal(user.semester, 'Student');
  assert.equal(user.profilePic, '/uploads/example.png');
  assert.equal(user.bio, 'Hello there');
  assert.equal(user.bio.length, 11);

  const defaults = new dbUser({ username: 'Test', semester: 'Student' });
  await assert.doesNotReject(defaults.validate());
  assert.equal(defaults.profilePic, null);
  assert.equal(defaults.bio, '');
});

test('dbUser has no enum on emailNormalized, username, semester, profilePic or bio', () => {
  for (const field of ['emailNormalized', 'username', 'semester', 'profilePic', 'bio']) {
    assert.deepEqual(dbUser.schema.path(field).enumValues, []);
  }
});

test('forum model references to dbUser remain unchanged', () => {
  assert.equal(tPost.schema.path('userId').instance, 'ObjectId');
  assert.equal(tPost.schema.path('userId').options.ref, 'dbUser');
  assert.equal(tPost.schema.path('userId').options.required, true);

  assert.equal(tPost.schema.path('comments').schema.path('user').instance, 'ObjectId');
  assert.equal(tPost.schema.path('comments').schema.path('user').options.ref, 'dbUser');
  assert.equal(tPost.schema.path('comments').schema.path('user').options.required, true);

  assert.equal(Conversation.schema.path('participants.0').instance, 'ObjectId');
  assert.equal(Conversation.schema.path('participants.0').options.ref, 'dbUser');
  assert.equal(Conversation.schema.path('messages.sender').instance, 'ObjectId');
  assert.equal(Conversation.schema.path('messages.sender').options.ref, 'dbUser');

  assert.equal(Event.schema.path('userId').instance, 'ObjectId');
  assert.equal(Event.schema.path('userId').options.ref, 'dbUser');
  assert.equal(Event.schema.path('userId').options.required, true);
  assert.equal(Event.schema.path('attending.0').instance, 'ObjectId');
  assert.equal(Event.schema.path('attending.0').options.ref, 'dbUser');
  assert.equal(Event.schema.path('comments.user').instance, 'ObjectId');
  assert.equal(Event.schema.path('comments.user').options.ref, 'dbUser');

  assert.equal(Poll.schema.path('userId').instance, 'ObjectId');
  assert.equal(Poll.schema.path('userId').options.ref, 'dbUser');
  assert.equal(Poll.schema.path('userId').options.required, true);
  assert.equal(Poll.schema.path('answers.0.answered.0').instance, 'ObjectId');
  assert.equal(Poll.schema.path('answers.0.answered.0').options.ref, 'dbUser');
});

test('tPost requires a valid userId, title and description', async () => {
  const valid = { userId: USER_ID, title: ' Title ', description: ' Description ' };
  for (const missingField of ['userId', 'title', 'description']) {
    const value = { ...valid };
    delete value[missingField];
    await expectValidationError(new tPost(value), missingField);
  }

  await expectValidationError(new tPost({ ...valid, userId: 'not-an-object-id' }), 'userId');

  const post = new tPost(valid);
  await assert.doesNotReject(post.validate());
  assert.equal(post.title, 'Title');
  assert.equal(post.description, 'Description');
  assert.ok(post.userId.equals(new mongoose.Types.ObjectId(USER_ID)));
});

test('tPost tags and embedded comments are arrays with nested validation', async () => {
  const post = new tPost({
    userId: USER_ID,
    title: 'Title',
    description: 'Description',
    tags: [' study ', 'javascript'],
    comments: [
      { user: USER_ID, text: '  hello  ' },
      { user: USER_ID, text: 'x'.repeat(1001) }
    ]
  });

  assert.ok(Array.isArray(post.tags));
  assert.ok(Array.isArray(post.comments));
  assert.equal(post.tags[0], ' study ');
  assert.equal(post.comments[0].text, 'hello');
  assert.ok(post.comments[0]._id instanceof mongoose.Types.ObjectId);
  await expectValidationError(post, 'comments.1.text');
});

test('embedded comments require valid user ObjectId and non-empty text up to 1000 characters', async () => {
  const commentOwner = new tPost({ userId: USER_ID, title: 'Title', description: 'Description' });
  commentOwner.comments.push({ user: USER_ID, text: 'valid' });
  await assert.doesNotReject(commentOwner.validate());

  const missingUser = new tPost({ userId: USER_ID, title: 'Title', description: 'Description' });
  missingUser.comments.push({ text: 'missing user' });
  await expectValidationError(missingUser, 'comments.0.user');

  const invalidUser = new tPost({ userId: USER_ID, title: 'Title', description: 'Description' });
  invalidUser.comments.push({ user: 'not-an-object-id', text: 'invalid user' });
  await expectValidationError(invalidUser, 'comments.0.user');

  const emptyText = new tPost({ userId: USER_ID, title: 'Title', description: 'Description' });
  emptyText.comments.push({ user: USER_ID, text: '   ' });
  await expectValidationError(emptyText, 'comments.0.text');
});

test('Conversation supports optional fields, ObjectId arrays and embedded messages', async () => {
  const empty = new Conversation();
  await assert.doesNotReject(empty.validate());

  const conversation = new Conversation({
    participants: [USER_ID, OTHER_USER_ID],
    messages: [{ sender: USER_ID, text: '  hello  ' }]
  });

  await assert.doesNotReject(conversation.validate());
  assert.ok(Array.isArray(conversation.participants));
  assert.ok(Array.isArray(conversation.messages));
  assert.ok(conversation.participants[0].equals(new mongoose.Types.ObjectId(USER_ID)));
  assert.ok(conversation.messages[0].sender.equals(new mongoose.Types.ObjectId(USER_ID)));
  assert.equal(conversation.messages[0].text, 'hello');
  assert.ok(conversation.messages[0].createdAt instanceof Date);
  assert.ok(Number.isFinite(conversation.messages[0].createdAt.getTime()));
  assert.ok(conversation.messages[0]._id instanceof mongoose.Types.ObjectId);
});

test('Conversation rejects invalid participant/sender ObjectIds and missing message text', async () => {
  const invalidParticipant = new Conversation({ participants: ['not-an-object-id'] });
  await expectValidationError(invalidParticipant, 'participants.0');

  const invalidSender = new Conversation({ messages: [{ sender: 'not-an-object-id', text: 'hello' }] });
  await expectValidationError(invalidSender, 'messages.0.sender');

  const missingText = new Conversation({ messages: [{ sender: USER_ID }] });
  await expectValidationError(missingText, 'messages.0.text');

  const emptyText = new Conversation({ messages: [{ sender: USER_ID, text: '   ' }] });
  await expectValidationError(emptyText, 'messages.0.text');
});

test('Event requires userId, title, description, dateFor and location', async () => {
  const valid = {
    userId: USER_ID,
    title: 'Event',
    description: 'Description',
    dateFor: new Date('2026-01-01T00:00:00.000Z'),
    location: 'Room'
  };

  for (const missingField of ['userId', 'title', 'description', 'dateFor', 'location']) {
    const value = { ...valid };
    delete value[missingField];
    await expectValidationError(new Event(value), missingField);
  }

  const event = new Event(valid);
  await assert.doesNotReject(event.validate());
  assert.equal(event.title, 'Event');
  assert.equal(event.location, 'Room');
  assert.ok(event.userId.equals(new mongoose.Types.ObjectId(USER_ID)));
  assert.equal(event.dateFor.toISOString(), '2026-01-01T00:00:00.000Z');
});

test('Event rejects invalid dates, user ids, attending ids and embedded comments', async () => {
  const base = {
    userId: USER_ID,
    title: 'Event',
    description: 'Description',
    dateFor: new Date('2026-01-01T00:00:00.000Z'),
    location: 'Room'
  };

  await expectValidationError(new Event({ ...base, dateFor: 'not-a-date' }), 'dateFor');
  await expectValidationError(new Event({ ...base, userId: 'not-an-object-id' }), 'userId');
  await expectValidationError(new Event({ ...base, attending: ['not-an-object-id'] }), 'attending.0');

  const event = new Event(base);
  event.comments.push({ user: USER_ID, text: 'valid' });
  await assert.doesNotReject(event.validate());

  event.comments[0].user = 'not-an-object-id';
  await expectValidationError(event, 'comments.0.user');

  const eventWithoutCommentUser = new Event(base);
  eventWithoutCommentUser.comments.push({ text: 'missing user' });
  await expectValidationError(eventWithoutCommentUser, 'comments.0.user');

  const eventWithBlankCommentText = new Event(base);
  eventWithBlankCommentText.comments.push({ user: USER_ID, text: '   ' });
  await expectValidationError(eventWithBlankCommentText, 'comments.0.text');
});

test('Event optional fields and attending array are valid when supplied correctly', async () => {
  const event = new Event({
    userId: USER_ID,
    title: 'Event',
    description: 'Description',
    picture: '/uploads/test.png',
    dateFor: '2026-01-01T00:00:00.000Z',
    location: 'Room',
    tags: ['study'],
    attending: [USER_ID, OTHER_USER_ID]
  });

  await assert.doesNotReject(event.validate());
  assert.ok(Array.isArray(event.tags));
  assert.ok(Array.isArray(event.attending));
  assert.equal(event.attending.length, 2);
  assert.equal(event.picture, '/uploads/test.png');

  const withoutOptionals = new Event({
    userId: USER_ID,
    title: 'Event',
    description: 'Description',
    dateFor: '2026-01-01T00:00:00.000Z',
    location: 'Room'
  });
  await assert.doesNotReject(withoutOptionals.validate());
});

test('Poll requires userId, title, dateFor and valid embedded answer text', async () => {
  const valid = {
    userId: USER_ID,
    title: 'Poll',
    dateFor: new Date('2026-01-01T00:00:00.000Z'),
    answers: [{ answer: 'A' }, { answer: 'B' }]
  };

  for (const missingField of ['userId', 'title', 'dateFor']) {
    const value = { ...valid };
    delete value[missingField];
    await expectValidationError(new Poll(value), missingField);
  }

  await expectValidationError(new Poll({ ...valid, userId: 'not-an-object-id' }), 'userId');
  await expectValidationError(new Poll({ ...valid, dateFor: 'not-a-date' }), 'dateFor');
  await expectValidationError(new Poll({ ...valid, answers: [{ answer: '' }] }), 'answers.0.answer');

  const poll = new Poll(valid);
  await assert.doesNotReject(poll.validate());
  assert.ok(Array.isArray(poll.answers));
  assert.equal(poll.answers.length, 2);
  assert.ok(poll.answers[0]._id instanceof mongoose.Types.ObjectId);
});

test('Poll description is optional and answers retain answered ObjectId arrays', async () => {
  const poll = new Poll({
    userId: USER_ID,
    title: 'Poll',
    dateFor: '2026-01-01T00:00:00.000Z',
    answers: [{ answer: 'A', answered: [USER_ID, OTHER_USER_ID] }]
  });

  await assert.doesNotReject(poll.validate());
  assert.equal(poll.description, undefined);
  assert.ok(Array.isArray(poll.answers[0].answered));
  assert.equal(poll.answers[0].answered.length, 2);
  assert.ok(poll.answers[0].answered[0].equals(new mongoose.Types.ObjectId(USER_ID)));

  await expectValidationError(
    new Poll({
      userId: USER_ID,
      title: 'Poll',
      dateFor: '2026-01-01T00:00:00.000Z',
      answers: [{ answer: 'A', answered: ['not-an-object-id'] }]
    }),
    'answers.0.answered.0'
  );
});

test('Poll answer text is trimmed and no enum is declared on profile-like model fields', async () => {
  const poll = new Poll({
    userId: USER_ID,
    title: ' Poll ',
    description: ' Description ',
    dateFor: '2026-01-01T00:00:00.000Z',
    tags: [' study '],
    answers: [{ answer: ' Answer ' }]
  });

  await assert.doesNotReject(poll.validate());
  assert.equal(poll.title, 'Poll');
  assert.equal(poll.description, 'Description');
  assert.equal(poll.answers[0].answer, 'Answer');
  assert.ok(Array.isArray(poll.tags));
});
