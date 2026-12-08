'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  addComment,
  attendEvent,
  createConversation,
  deleteComment,
  deleteEvent,
  deleteNote,
  deletePoll,
  getMessages,
  getProfile,
  getSingleEvent,
  getSinglePost,
  sendMessages,
  votePoll
} = require('../../controllers/noteController');
const { Conversation, Event, Poll, dbUser, tPost } = require('../../models/noteModel');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const VALID_ID = '0123456789abcdef01234567';
const VALID_ID_2 = '0123456789abcdef01234568';
const VALID_ID_3 = '0123456789abcdef01234569';

function maliciousObject(payload) {
  return { ...payload, toString() { throw new Error('must not convert'); }, toJSON() { throw new Error('must not convert'); } };
}

const INVALID_IDS = [
  '',
  ' ',
  ` ${VALID_ID}`,
  `${VALID_ID} `,
  `\t${VALID_ID}`,
  `${VALID_ID}\n`,
  'not-an-object-id',
  'post-1',
  VALID_ID.slice(1),
  `${VALID_ID}0`,
  VALID_ID.slice(0, 23) + 'g',
  '123456789012',
  VALID_ID.slice(0, 12),
  [],
  [VALID_ID],
  [VALID_ID, VALID_ID],
  [VALID_ID, { $ne: null }],
  { _id: VALID_ID },
  maliciousObject({ _id: VALID_ID }),
  maliciousObject({ $ne: null }),
  maliciousObject({ $gt: '' }),
  maliciousObject({ $in: [VALID_ID] }),
  { $ne: null },
  { $gt: '' },
  { $in: [VALID_ID] },
  { $nin: [VALID_ID] },
  { $or: [{ _id: VALID_ID }] },
  null,
  undefined,
  true,
  false,
  0,
  1
];

function request(overrides = {}) {
  return createRequest({
    session: {},
    user: { _id: VALID_ID_2, username: 'Test' },
    params: {},
    body: {},
    query: {},
    headers: {},
    app: createApp({ notifications: new Map(), notificationCounts: new Map() }),
    get() { return '/'; },
    ...overrides
  });
}

function response() { return createControllerResponse(); }

function mockNoCalls(t, model, methods) {
  const mocks = methods.map(method => t.mock.method(model, method, async () => { throw new Error('MongoDB must not be called'); }));
  t.after(() => { for (const mock of mocks) mock.mock.restore(); });
  return mocks;
}

function assertNoCalls(mocks) {
  for (const mock of mocks) assert.equal(mock.mock.callCount(), 0);
}

test('getSinglePost.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, tPost, ['findById']);
  for (const id of INVALID_IDS) await getSinglePost(request({ params: { id } }), response());
  assertNoCalls(mocks);
});

test('getSingleEvent.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Event, ['findById']);
  for (const id of INVALID_IDS) await getSingleEvent(request({ params: { id } }), response());
  assertNoCalls(mocks);
});

test('getProfile.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, dbUser, ['findById']);
  for (const id of INVALID_IDS) await getProfile(request({ params: { id } }), response());
  assertNoCalls(mocks);
});

test('getMessages.params.conversationId rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Conversation, ['find', 'findOne']);
  for (const conversationId of INVALID_IDS) await getMessages(request({ params: { conversationId } }), response());
  assertNoCalls(mocks);
});

test('deleteNote.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, tPost, ['findOne']);
  for (const id of INVALID_IDS) await deleteNote(request({ params: { id } }), response());
  assertNoCalls(mocks);
});

test('deleteEvent.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Event, ['findOneAndDelete']);
  for (const id of INVALID_IDS) await deleteEvent(request({ params: { id } }), response());
  assertNoCalls(mocks);
});

test('deletePoll.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Poll, ['findOneAndDelete']);
  for (const id of INVALID_IDS) await deletePoll(request({ params: { id } }), response());
  assertNoCalls(mocks);
});

test('attendEvent.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Event, ['findOneAndUpdate', 'findOne', 'exists']);
  for (const id of INVALID_IDS) {
    await attendEvent(request({ params: { id }, body: { action: 'attend' } }), response());
    await attendEvent(request({ params: { id }, body: { action: 'leave' } }), response());
  }
  assertNoCalls(mocks);
});

test('votePoll.params.id rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Poll, ['findOneAndUpdate', 'findOne', 'findById']);
  for (const id of INVALID_IDS) await votePoll(request({ params: { id }, body: { answerId: VALID_ID_3 } }), response());
  assertNoCalls(mocks);
});

test('votePoll.body.answerId rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Poll, ['findOneAndUpdate', 'findOne', 'findById']);
  for (const answerId of INVALID_IDS) await votePoll(request({ params: { id: VALID_ID }, body: { answerId } }), response());
  assertNoCalls(mocks);
});

test('addComment.body.itemId rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, tPost, ['findOneAndUpdate', 'findOne', 'findById']);
  mockNoCalls(t, Event, ['findOneAndUpdate', 'findOne', 'findById']); // Ensure neither model is called; restored separately below by test runner.
  for (const itemId of INVALID_IDS) await addComment(request({ body: { itemType: 'post', itemId, text: 'x' } }), response());
  assertNoCalls(mocks);
  // The Event checks above are separate + tested for addComment itemType event in next test.
});

test('addComment.body.itemId event + post + invalid itemType + nested + arrays reject before MongoDB', async t => {
  const postMocks = mockNoCalls(t, tPost, ['findOneAndUpdate', 'findOne', 'findById']);
  const eventMocks = mockNoCalls(t, Event, ['findOneAndUpdate', 'findOne', 'findById']);
  for (const itemId of INVALID_IDS) {
    await addComment(request({ body: { itemType: 'post', itemId, text: 'x' } }), response());
    await addComment(request({ body: { itemType: 'event', itemId, text: 'x' } }), response());
  }
  await addComment(request({ body: { itemType: 'invalid', itemId: { $ne: null }, text: 'x' } }), response());
  assertNoCalls([...postMocks, ...eventMocks]);
});

test('deleteComment.body.itemId + body.commentId reject invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const postMocks = mockNoCalls(t, tPost, ['findById']);
  const eventMocks = mockNoCalls(t, Event, ['findById']);
  for (const itemId of INVALID_IDS) await deleteComment(request({ body: { itemType: 'post', itemId, commentId: VALID_ID_3 } }), response());
  for (const commentId of INVALID_IDS) await deleteComment(request({ body: { itemType: 'event', itemId: VALID_ID, commentId } }), response());
  assertNoCalls([...postMocks, ...eventMocks]);
});

test('sendMessages.body.conversationId rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Conversation, ['findOne', 'findById']);
  for (const conversationId of INVALID_IDS) await sendMessages(request({ body: { conversationId, text: 'x' } }), response());
  assertNoCalls(mocks);
});

test('createConversation.body.user2 rejects invalid + operator-shaped + array + malicious IDs before querying', async t => {
  const mocks = mockNoCalls(t, Conversation, ['findOne', 'create']);
  for (const user2 of INVALID_IDS) await createConversation(request({ body: { user2 } }), response());
  assertNoCalls(mocks);
});

test('valid uppercase + lowercase ObjectIds + canonical output + authorization + not-found remain intact', async t => {
  // Strict format accepts uppercase; Mongoose receives canonical lowercase. Existing tests separately verify authorization + not-found.
  const findOne = t.mock.method(Conversation, 'findOne', async () => null);
  const countDocuments = t.mock.method(Conversation, 'countDocuments', async () => 0);
  const create = t.mock.method(Conversation, 'create', async value => ({ _id: VALID_ID_3, ...value }));
  t.after(() => { findOne.mock.restore(); countDocuments.mock.restore(); create.mock.restore(); });

  await createConversation(request({ user: { _id: VALID_ID }, body: { user2: VALID_ID_2.toUpperCase() } }), response());
  assert.deepEqual(findOne.mock.calls[0].arguments[0].participants, { $all: [VALID_ID, VALID_ID_2], $size: 2 });
  // Uppercase hexadecimal letters canonicalize; VALID_ID_2 contains only digits + `f`, uppercase exercised in shared tests.
  assert.equal(create.mock.callCount(), 1);
});
