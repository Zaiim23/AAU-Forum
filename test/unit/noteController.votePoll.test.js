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
  const answers = [{ _id: '0123456789abcdef0123456b', answer: 'A', answered: [] }];
  const poll = { _id: '0123456789abcdef01234569', dateFor: new Date(0), answers, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(Poll, 'findById', async () => poll);
  t.after(() => findById.mock.restore());
  const { app } = makeApp();
  const req = createRequest({ session: {}, user: { _id: '0123456789abcdef01234567' }, params: { id: '0123456789abcdef01234569' }, body: { answerId: '0123456789abcdef0123456b' }, app, headers: {}, get() { return '/Polls'; } });
  const res = createControllerResponse();

  await votePoll(req, res);

  assert.deepEqual(res.redirects, ['/Polls']);
  assert.deepEqual(answers[0].answered, []);
  assert.equal(poll.saved, false);
});

test('votePoll rejects an invalid answer without changing or saving', async t => {
  const answers = { id() { return null; } };
  const poll = { _id: '0123456789abcdef01234569', dateFor: new Date(Date.now() + 86400000), answers, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(Poll, 'findById', async () => poll);
  t.after(() => findById.mock.restore());
  const { app } = makeApp();
  const req = createRequest({ session: {}, user: { _id: '0123456789abcdef01234567' }, params: { id: '0123456789abcdef01234569' }, body: { answerId: '0123456789abcdef0123456d' }, app, headers: {}, get() { return '/Polls'; } });
  const res = createControllerResponse();

  await votePoll(req, res);

  assert.deepEqual(res.redirects, ['/Polls']);
  assert.equal(poll.saved, false);
});

test('votePoll rejects malformed + operator-shaped answerId before querying or saving', async t => {
  const findById = t.mock.method(Poll, 'findById', async () => { throw new Error('should not query'); });
  t.after(() => findById.mock.restore());
  const { app } = makeApp();
  for (const answerId of ['', 'missing', '0123456789abcdef0123456', '0123456789abcdef0123456g', ' 0123456789abcdef0123456d', '0123456789abcdef0123456d ', { $ne: null }, { $gt: '' }, { $in: ['0123456789abcdef0123456d'] }, ['0123456789abcdef0123456d'], null, undefined]) {
    const req = createRequest({ session: {}, user: { _id: '0123456789abcdef01234567' }, params: { id: '0123456789abcdef01234569' }, body: { answerId }, app, headers: {}, get() { return '/Polls'; } });
    const res = createControllerResponse();
    await votePoll(req, res);
    assert.deepEqual(res.redirects, ['/Polls']);
  }
  assert.equal(findById.mock.callCount(), 0);
});

test('votePoll removes prior vote, records selected answer, saves and emits totals', async t => {
  const answeredA = ['0123456789abcdef01234567', '0123456789abcdef01234568'];
  const answeredB = ['0123456789abcdef01234567', '0123456789abcdef0123456a'];
  const selected = { _id: '0123456789abcdef0123456c', answer: 'B', answered: answeredB };
  const answers = [
    { _id: '0123456789abcdef0123456b', answer: 'A', answered: answeredA },
    selected
  ];
  answers.id = function answerId(id) { return this.find(answer => answer._id === id); };
  const poll = { _id: '0123456789abcdef01234569', dateFor: new Date(Date.now() + 86400000), answers, saved: false, async save() { this.saved = true; } };
  const findById = t.mock.method(Poll, 'findById', async id => {
    assert.equal(id, '0123456789abcdef01234569');
    return poll;
  });
  t.after(() => findById.mock.restore());
  const { app, emitted } = makeApp();
  const req = createRequest({ session: {}, user: { _id: '0123456789abcdef01234567' }, params: { id: '0123456789abcdef01234569' }, body: { answerId: '0123456789abcdef0123456c' }, app, headers: {}, get() { return '/Polls'; } });
  const res = createControllerResponse();

  await votePoll(req, res);

  assert.deepEqual(answers[0].answered, ['0123456789abcdef01234568']);
  assert.deepEqual(selected.answered, ['0123456789abcdef0123456a', '0123456789abcdef01234567']);
  assert.equal(poll.saved, true);
  assert.equal(findById.mock.callCount(), 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, 'poll:0123456789abcdef01234569');
  assert.equal(emitted[0].event, 'poll:update');
  assert.deepEqual(emitted[0].payload, {
    id: '0123456789abcdef01234569',
    answers: [{ id: '0123456789abcdef0123456b', count: 1 }, { id: '0123456789abcdef0123456c', count: 2 }],
    total: 3
  });
  assert.deepEqual(res.redirects, ['/Polls']);
});
