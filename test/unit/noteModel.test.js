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

test('dbUser requires Userid, username and semester', async () => {
  for (const missingField of ['Userid', 'username', 'semester']) {
    const value = {
      Userid: 'test',
      username: 'Test User',
      semester: '1st semester student'
    };
    delete value[missingField];
    const user = new dbUser(value);
    await expectValidationError(user, missingField);
  }
});

test('dbUser rejects empty required strings', async () => {
  const user = new dbUser({ Userid: '   ', username: '', semester: '  ' });
  await assert.rejects(user.validate(), error => {
    assert.ok(error instanceof mongoose.Error.ValidationError);
    assert.ok(error.errors.Userid);
    assert.ok(error.errors.username);
    assert.ok(error.errors.semester);
    return true;
  });
});

test('dbUser trims strings, applies defaults and enforces bio maxlength', async () => {
  const user = new dbUser({
    Userid: '  test  ',
    username: '  Test User  ',
    semester: '  Student  ',
    bio: ` ${'x'.repeat(501)} `
  });

  await expectValidationError(user, 'bio');
  assert.equal(user.Userid, 'test');
  assert.equal(user.username, 'Test User');
  assert.equal(user.semester, 'Student');
  assert.equal(user.profilePic, null);
  assert.equal(user.bio.trim().length, 501);

  const valid = new dbUser({ Userid: 'test', username: 'Test', semester: 'Student' });
  await assert.doesNotReject(valid.validate());
  assert.equal(valid.profilePic, null);
  assert.equal(valid.bio, '');

  const validWithBio = new dbUser({ Userid: 'test', username: 'Test', semester: 'Student', bio: '  Hello there  ' });
  await assert.doesNotReject(validWithBio.validate());
  assert.equal(validWithBio.bio, 'Hello there');
});

test('dbUser has a unique schema index on Userid without testing a real database index', () => {
  const useridIndex = dbUser.schema.indexes().find(([fields]) => fields.Userid === 1);
  assert.ok(useridIndex);
  assert.equal(useridIndex[1].unique, true);
  assert.equal(dbUser.schema.path('Userid').instance, 'String');
  assert.equal(dbUser.schema.path('Userid').options.trim, true);
  assert.equal(dbUser.schema.path('Userid').options.unique, true);
});

test('dbUser has no enum on Userid, username, semester, profilePic or bio', () => {
  for (const field of ['Userid', 'username', 'semester', 'profilePic', 'bio']) {
    assert.deepEqual(dbUser.schema.path(field).enumValues, []);
  }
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
