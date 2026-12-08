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
    user: { _id: '0123456789abcdef01234567' },
    headers: {},
    body: { itemType, itemId: '0123456789abcdef0123456a', commentId: '0123456789abcdef0123456b', redirectTo: '/post/0123456789abcdef0123456a', ...body },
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
  const comment = { _id: '0123456789abcdef0123456b', user: '0123456789abcdef01234567', deleteOneCalls: 0, deleteOne() { this.deleteOneCalls += 1; } };
  const item = {
    comments: { id(id) { return id === '0123456789abcdef0123456b' ? comment : null; } },
    saved: false,
    async save() { this.saved = true; }
  };
  const findById = t.mock.method(tPost, 'findById', async id => {
    assert.equal(id, '0123456789abcdef0123456a');
    return item;
  });
  t.after(() => findById.mock.restore());

  const res = createControllerResponse();
  await deleteComment(makeRequest('post'), res);

  assert.equal(comment.deleteOneCalls, 1);
  assert.equal(item.saved, true);
  assert.equal(findById.mock.callCount(), 1);
  assert.deepEqual(findById.mock.calls[0].arguments, ['0123456789abcdef0123456a']);
  assert.deepEqual(res.redirects, ['/post/0123456789abcdef0123456a']);
});

test('deleteComment rejects a comment not owned by the session user', async t => {
  const comment = { _id: '0123456789abcdef0123456b', user: '0123456789abcdef01234568', deleteOneCalls: 0, deleteOne() { this.deleteOneCalls += 1; } };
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

  assert.deepEqual(res.redirects, ['/post/0123456789abcdef0123456a']);
  assert.equal(item.saved, false);
});
