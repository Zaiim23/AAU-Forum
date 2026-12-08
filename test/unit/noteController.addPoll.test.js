'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { addPoll } = require('../../controllers/noteController');
const { Poll } = require('../../models/noteModel');
const { createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

function makeRequest(options) {
  return createRequest({
    session: {},
    user: { _id: '0123456789abcdef01234567' },
    body: {
      options,
      title: 'Study room',
      description: 'Pick one',
      tags: 'Study, Other',
      dateFor: '2026-01-01T00:00:00.000Z'
    }
  });
}

test('addPoll rejects fewer than two non-empty options without creating a poll', async t => {
  const create = t.mock.method(Poll, 'create', async () => {
    throw new Error('should not create');
  });
  t.after(() => create.mock.restore());

  const res = createControllerResponse();
  await addPoll(makeRequest(' Only ,,  '), res);

  assert.deepEqual(res.statusCalls, [400]);
  assert.equal(res.renderCalls.length, 1);
  assert.equal(res.renderCalls[0].view, 'createPoll');
  assert.equal(res.renderCalls[0].locals.error, 'Add at least two poll options.');
  assert.equal(create.mock.callCount(), 0);
});

test('addPoll creates normalized options and tags with the current user', async t => {
  const countDocuments = t.mock.method(Poll, 'countDocuments', async () => 0);
  const create = t.mock.method(Poll, 'create', async data => ({ _id: 'poll-1', ...data }));
  t.after(() => { countDocuments.mock.restore(); create.mock.restore(); });

  const res = createControllerResponse();
  await addPoll(makeRequest(' Room A, Room B ,Room C'), res);

  assert.equal(create.mock.callCount(), 1);
  const created = create.mock.calls[0].arguments[0];
  assert.equal(created.userId, '0123456789abcdef01234567');
  assert.equal(created.title, 'Study room');
  assert.equal(created.description, 'Pick one');
  assert.deepEqual(created.tags, ['study', 'other']);
  assert.equal(created.dateFor, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(created.answers, [
    { answer: 'Room A', answered: [] },
    { answer: 'Room B', answered: [] },
    { answer: 'Room C', answered: [] }
  ]);
  assert.deepEqual(res.redirects, ['/Polls']);
});

test('addPoll renders an error when poll creation fails', async t => {
  const countDocuments = t.mock.method(Poll, 'countDocuments', async () => 0);
  const create = t.mock.method(Poll, 'create', async () => {
    throw new Error('database failure');
  });
  t.after(() => { countDocuments.mock.restore(); create.mock.restore(); });

  const res = createControllerResponse();
  await addPoll(makeRequest('A,B'), res);

  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(res.statusCalls, [400]);
  assert.equal(res.renderCalls[0].view, 'createPoll');
  assert.equal(res.renderCalls[0].locals.error, 'Please complete all poll fields.');
});
