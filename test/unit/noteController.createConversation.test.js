'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createConversation } = require('../../controllers/noteController');
const { Conversation } = require('../../models/noteModel');
const { createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const USER_1 = '0123456789abcdef01234568';
const USER_2 = '0123456789abcdef01234569';

function makeRequest(user2 = USER_2) {
  return createRequest({
    session: {},
    user: { _id: USER_1 },
    body: { user2 }
  });
}

test('createConversation rejects invalid recipient ObjectIds without querying', async t => {
  const findOne = t.mock.method(Conversation, 'findOne', async () => {
    throw new Error('should not query');
  });
  t.after(() => findOne.mock.restore());
  const res = createControllerResponse();

  await createConversation(makeRequest('not-an-object-id'), res);

  assert.deepEqual(res.redirects, ['/Messages']);
  assert.equal(findOne.mock.callCount(), 0);
});

test('createConversation rejects starting a conversation with self', async t => {
  const findOne = t.mock.method(Conversation, 'findOne', async () => {
    throw new Error('should not query');
  });
  t.after(() => findOne.mock.restore());
  const res = createControllerResponse();

  await createConversation(makeRequest(USER_1), res);

  assert.deepEqual(res.redirects, ['/Messages']);
  assert.equal(findOne.mock.callCount(), 0);
});

test('createConversation reuses an existing two-person conversation', async t => {
  const existing = { _id: 'conversation-1' };
  const findOne = t.mock.method(Conversation, 'findOne', async query => {
    assert.deepEqual(query, { participants: { $all: [USER_1, USER_2], $size: 2 } });
    return existing;
  });
  const create = t.mock.method(Conversation, 'create', async () => {
    throw new Error('should not create');
  });
  t.after(() => findOne.mock.restore());
  t.after(() => create.mock.restore());
  const res = createControllerResponse();

  await createConversation(makeRequest(), res);

  assert.deepEqual(res.redirects, ['/Messages/conversation-1']);
  assert.equal(findOne.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 0);
});

test('createConversation creates a two-participant conversation when none exists', async t => {
  const findOne = t.mock.method(Conversation, 'findOne', async () => null);
  const countDocuments = t.mock.method(Conversation, 'countDocuments', async () => 0);
  const create = t.mock.method(Conversation, 'create', async data => ({ _id: 'conversation-1', ...data }));
  t.after(() => findOne.mock.restore());
  t.after(() => countDocuments.mock.restore());
  t.after(() => create.mock.restore());
  const res = createControllerResponse();

  await createConversation(makeRequest(), res);

  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(create.mock.calls[0].arguments[0], { participants: [USER_1, USER_2], messages: [] });
  assert.deepEqual(res.redirects, ['/Messages/conversation-1']);
});
