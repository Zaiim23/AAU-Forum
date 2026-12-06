'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { votePoll } = require('../../controllers/noteController');
const { Poll } = require('../../models/noteModel');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

function makeApp() {
  const app = createApp();
  const emitted = [];
  app.set('io', { to(room) { return { emit(event, payload) { emitted.push({ room, event, payload }); } }; } });
  return { app, emitted };
}

test('votePoll rejects an expired poll without changing answers', async t => {
  const answers = [{ _id: 'a', answer: 'A', answered: [] }];
  const poll = { _id: 'poll-1', dateFor: new Date(0), answers, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(Poll, 'findById', async () => poll);
  t.after(() => findById.mock.restore());
  const { app } = makeApp();
  const req = createRequest({ session: { user: { _id: 'user-1' } }, params: { id: 'poll-1' }, body: { answerId: 'a' }, app, headers: {}, get() { return '/Polls'; } });
  const res = createControllerResponse();

  await votePoll(req, res);

  assert.deepEqual(res.redirects, ['/Polls']);
  assert.deepEqual(answers[0].answered, []);
  assert.equal(poll.saved, false);
});

test('votePoll rejects an invalid answer without changing or saving', async t => {
  const answers = { id() { return null; } };
  const poll = { _id: 'poll-1', dateFor: new Date(Date.now() + 86400000), answers, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(Poll, 'findById', async () => poll);
  t.after(() => findById.mock.restore());
  const { app } = makeApp();
  const req = createRequest({ session: { user: { _id: 'user-1' } }, params: { id: 'poll-1' }, body: { answerId: 'missing' }, app, get() { return '/Polls'; } });
  const res = createControllerResponse();

  await votePoll(req, res);

  assert.deepEqual(res.redirects, ['/Polls']);
  assert.equal(poll.saved, false);
});

test('votePoll removes prior vote, records selected answer, saves and emits totals', async t => {
  const answeredA = ['user-1', 'user-2'];
  const answeredB = ['user-1', 'user-3'];
  const selected = { _id: 'b', answer: 'B', answered: answeredB };
  const answers = [
    { _id: 'a', answer: 'A', answered: answeredA },
    selected
  ];
  answers.id = function answerId(id) { return this.find(answer => answer._id === id); };
  const poll = { _id: 'poll-1', dateFor: new Date(Date.now() + 86400000), answers, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(Poll, 'findById', async id => {
    assert.equal(id, 'poll-1');
    return poll;
  });
  t.after(() => findById.mock.restore());
  const { app, emitted } = makeApp();
  const req = createRequest({ session: { user: { _id: 'user-1' } }, params: { id: 'poll-1' }, body: { answerId: 'b' }, app, headers: {}, get() { return '/Polls'; } });
  const res = createControllerResponse();

  await votePoll(req, res);

  assert.deepEqual(answers[0].answered, ['user-2']);
  assert.deepEqual(selected.answered, ['user-3', 'user-1']);
  assert.equal(poll.saved, true);
  assert.equal(findById.mock.callCount(), 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, 'poll:poll-1');
  assert.equal(emitted[0].event, 'poll:update');
  assert.deepEqual(emitted[0].payload, {
    id: 'poll-1',
    answers: [{ id: 'a', count: 1 }, { id: 'b', count: 2 }],
    total: 3
  });
  assert.deepEqual(res.redirects, ['/Polls']);
});
