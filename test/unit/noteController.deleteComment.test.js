'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { deleteComment } = require('../../controllers/noteController');
const { tPost } = require('../../models/noteModel');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

function makeRequest(itemType, body = {}) {
  return createRequest({
    session: {},
    user: { _id: 'user-1' },
    headers: {},
    body: { itemType, itemId: 'item-1', commentId: 'comment-1', redirectTo: '/post/item-1', ...body },
    app: createApp()
  });
}

test('deleteComment rejects invalid item types before querying a model', async t => {
  const findById = t.mock.method(tPost, 'findById', async () => {
    throw new Error('should not query');
  });
  t.after(() => findById.mock.restore());

  const res = createControllerResponse();
  await deleteComment(makeRequest('invalid'), res);

  assert.deepEqual(res.statusCalls, [400]);
  assert.deepEqual(res.sent, ['Invalid item type']);
  assert.equal(findById.mock.callCount(), 0);
});

test('deleteComment deletes an owned post comment with correct model calls', async t => {
  const comment = { _id: 'comment-1', user: 'user-1', deleteOneCalls: 0, deleteOne() { this.deleteOneCalls += 1; } };
  const item = {
    comments: { id(id) { return id === 'comment-1' ? comment : null; } },
    saved: false,
    async save() { this.saved = true; }
  };
  const findById = t.mock.method(tPost, 'findById', async id => {
    assert.equal(id, 'item-1');
    return item;
  });
  t.after(() => findById.mock.restore());

  const res = createControllerResponse();
  await deleteComment(makeRequest('post'), res);

  assert.equal(comment.deleteOneCalls, 1);
  assert.equal(item.saved, true);
  assert.equal(findById.mock.callCount(), 1);
  assert.deepEqual(findById.mock.calls[0].arguments, ['item-1']);
  assert.deepEqual(res.redirects, ['/post/item-1']);
});

test('deleteComment rejects a comment not owned by the session user', async t => {
  const comment = { _id: 'comment-1', user: 'user-2', deleteOneCalls: 0, deleteOne() { this.deleteOneCalls += 1; } };
  const item = { comments: { id() { return comment; } }, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(tPost, 'findById', async () => item);
  t.after(() => findById.mock.restore());

  const res = createControllerResponse();
  await deleteComment(makeRequest('post'), res);

  assert.deepEqual(res.statusCalls, [403]);
  assert.deepEqual(res.sent, ['Not allowed']);
  assert.equal(comment.deleteOneCalls, 0);
  assert.equal(item.saved, false);
});

test('deleteComment redirects when no matching comment exists', async t => {
  const item = { comments: { id() { return null; } }, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(tPost, 'findById', async () => item);
  t.after(() => findById.mock.restore());

  const res = createControllerResponse();
  await deleteComment(makeRequest('post'), res);

  assert.deepEqual(res.redirects, ['/post/item-1']);
  assert.equal(item.saved, false);
});
