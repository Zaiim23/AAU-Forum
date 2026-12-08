'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { deleteNote } = require('../../controllers/noteController');
const { tPost } = require('../../models/noteModel');
const { createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

function makeRequest(id = '0123456789abcdef0123456a') {
  return createRequest({
    session: {},
    user: { _id: '0123456789abcdef01234567' },
    params: { id }
  });
}

test('deleteNote only deletes a post owned by the current user', async t => {
  const post = { _id: '0123456789abcdef0123456a', userId: '0123456789abcdef01234567', deleted: false, async deleteOne() { this.deleted = true; } };
  const findOne = t.mock.method(tPost, 'findOne', async query => {
    assert.deepEqual(query, { _id: '0123456789abcdef0123456a', userId: '0123456789abcdef01234567' });
    return post;
  });
  t.after(() => findOne.mock.restore());

  const res = createControllerResponse();
  await deleteNote(makeRequest(), res);

  assert.equal(post.deleted, true);
  assert.equal(findOne.mock.callCount(), 1);
  assert.deepEqual(findOne.mock.calls[0].arguments, [{ _id: '0123456789abcdef0123456a', userId: '0123456789abcdef01234567' }]);
  assert.deepEqual(res.redirects, ['/MyPosts']);
});

test('deleteNote does nothing when no owned post is found', async t => {
  const findOne = t.mock.method(tPost, 'findOne', async query => {
    assert.deepEqual(query, { _id: '0123456789abcdef0123456a', userId: '0123456789abcdef01234567' });
    return null;
  });
  t.after(() => findOne.mock.restore());

  const res = createControllerResponse();
  await deleteNote(makeRequest(), res);

  assert.deepEqual(res.redirects, ['/MyPosts']);
  assert.equal(findOne.mock.callCount(), 1);
});

test('deleteNote handles database errors', async t => {
  const findOne = t.mock.method(tPost, 'findOne', async () => {
    throw new Error('database failure');
  });
  t.after(() => findOne.mock.restore());

  const res = createControllerResponse();
  await deleteNote(makeRequest(), res);

  assert.deepEqual(res.statusCalls, [500]);
  assert.equal(res.renderCalls[0].view, 'error');
  assert.equal(res.renderCalls[0].locals.error, 'Unable to delete this post.');
});
