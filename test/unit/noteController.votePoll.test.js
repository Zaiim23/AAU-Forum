'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { votePoll } = require('../../controllers/noteController');
const { Poll } = require('../../models/noteModel');
const { CONTENT_LIMITS } = require('../../services/contentLimits');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const USER_ID = '0123456789abcdef01234567';
const OWNER_ID = '0123456789abcdef01234568';
const OTHER_ID = '0123456789abcdef01234569';
const SECOND_USER_ID = '0123456789abcdef0123456a';
const POLL_ID = '0123456789abcdef0123456b';
const ANSWER_A = '0123456789abcdef0123456c';
const ANSWER_B = '0123456789abcdef0123456d';
const MISSING_ANSWER = '0123456789abcdef0123456e';

function appWithIo() {
  const notifications = new Map();
  const notificationCounts = new Map();
  const app = createApp({ notifications, notificationCounts });
  const emitted = [];
  app.set('io', {
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        }
      };
    }
  });
  return { app, emitted, notifications, notificationCounts };
}

function request({
  answerId = ANSWER_A,
  id = POLL_ID,
  user = { _id: USER_ID, username: 'Test' },
  json = true,
  app,
  referrer = '/Polls'
} = {}) {
  return createRequest({
    session: {},
    user,
    params: { id },
    body: { answerId },
    headers: json ? { accept: 'application/json' } : {},
    app,
    get(name) { return name === 'Referrer' ? referrer : '/Polls'; }
  });
}

function makePoll({
  answeredA = [],
  answeredB = [],
  dateFor = new Date(Date.now() + 86400000)
} = {}) {
  return {
    _id: POLL_ID,
    userId: OWNER_ID,
    dateFor,
    answers: [
      { _id: ANSWER_A, answer: 'A', answered: answeredA },
      { _id: ANSWER_B, answer: 'B', answered: answeredB }
    ]
  };
}

function others(length) {
  return Array.from({ length }, () => OTHER_ID);
}

function totalVotes(poll) {
  return poll.answers.reduce((sum, answer) => sum + (Array.isArray(answer.answered) ? answer.answered.length : 0), 0);
}

function hasVoted(poll, userId) {
  return poll.answers.some(answer => Array.isArray(answer.answered) && answer.answered.some(id => id?.toString() === userId.toString()));
}

function applyVote(poll, userId, answerId) {
  const answers = poll.answers.map(answer => ({
    ...answer,
    answered: Array.isArray(answer.answered)
      ? answer.answered.filter(id => id?.toString() !== userId.toString())
      : []
  }));
  const selected = answers.find(answer => answer._id.toString() === answerId.toString());
  if (selected) selected.answered.push(userId);
  return { ...poll, answers };
}

function assertAtomicFilter(filter, answerId = ANSWER_A, userId = USER_ID) {
  assert.equal(filter._id.toString(), POLL_ID);
  assert.ok(filter.dateFor.$gte instanceof Date);
  assert.deepEqual(filter.answers, { $type: 'array' });
  assert.equal(filter['answers._id'].toString(), answerId.toString());
  assert.equal(filter.$or.length, 2);
  assert.equal(filter.$or[0]['answers.answered'].toString(), userId.toString());
  assert.equal(filter.$or[1].$expr.$lt[1], CONTENT_LIMITS.maxVotesPerPoll);
  const count = filter.$or[1].$expr.$lt[0].$sum.$map;
  assert.equal(count.input, '$answers');
  assert.equal(count.as, 'answer');
  assert.deepEqual(count.in.$size.$cond[0], { $isArray: '$$answer.answered' });
  assert.equal(count.in.$size.$cond[1], '$$answer.answered');
  assert.deepEqual(count.in.$size.$cond[2], []);
}

function assertVotePipeline(pipeline, answerId = ANSWER_A, userId = USER_ID) {
  assert.equal(Array.isArray(pipeline), true);
  assert.equal(pipeline.length, 1);
  assert.ok(pipeline[0].$set.updatedAt instanceof Date);

  const map = pipeline[0].$set.answers.$map;
  assert.equal(map.input, '$answers');
  assert.equal(map.as, 'answer');
  const selection = map.in.$mergeObjects[1].answered.$cond;
  assert.deepEqual(selection[0].$eq[0], '$$answer._id');
  assert.equal(selection[0].$eq[1].toString(), answerId.toString());
  const concat = selection[1].$concatArrays;
  assert.equal(concat[1].length, 1);
  assert.equal(concat[1][0].toString(), userId.toString());
  for (const branch of [concat[0], selection[2]]) {
    assert.equal(branch.$filter.as, 'voter');
    assert.deepEqual(branch.$filter.cond.$ne[0], '$$voter');
    assert.equal(branch.$filter.cond.$ne[1].toString(), userId.toString());
    assert.deepEqual(branch.$filter.input.$cond[0], { $isArray: '$$answer.answered' });
    assert.equal(branch.$filter.input.$cond[1], '$$answer.answered');
    assert.deepEqual(branch.$filter.input.$cond[2], []);
  }
}

function successfulUpdate(t, poll, assertions = () => {}, answerId = ANSWER_A) {
  return t.mock.method(Poll, 'findOneAndUpdate', async (filter, pipeline, options) => {
    assertAtomicFilter(filter, answerId);
    assertVotePipeline(pipeline, answerId);
    assertions(filter, pipeline, options);
    return poll;
  });
}

test('first vote uses one capacity-guarded atomic pipeline and emits only after the write', async t => {
  const { app, emitted, notifications } = appWithIo();
  const initial = makePoll({ answeredA: others(2) });
  const update = successfulUpdate(t, initial, (filter, pipeline, options) => {
    assert.equal(options.returnDocument, 'before');
    assert.equal(options.updatePipeline, true);
    assert.deepEqual(options.projection, { answers: 1, userId: 1 });
  });
  const findOne = t.mock.method(Poll, 'findOne', async () => { throw new Error('must not need a diagnostic read'); });
  const findById = t.mock.method(Poll, 'findById', async () => { throw new Error('must not load a poll'); });
  const save = t.mock.method(Poll.prototype, 'save', async () => { throw new Error('must not save a poll'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); save.mock.restore(); });
  const res = createControllerResponse();

  await votePoll(request({ app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(findOne.mock.callCount(), 0);
  assert.equal(findById.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: 3 }]);
  assert.deepEqual(res.redirects, []);
  assert.deepEqual(emitted, [{
    room: `poll:${POLL_ID}`,
    event: 'poll:update',
    payload: {
      id: POLL_ID,
      answers: [{ id: ANSWER_A, count: 3 }, { id: ANSWER_B, count: 0 }],
      total: 3
    }
  }]);
  assert.equal(notifications.size, 0);
});

test('an existing voter can change answers at capacity without increasing the total or notifying again', async t => {
  const { app, emitted, notifications } = appWithIo();
  const fullAnswered = [...others(CONTENT_LIMITS.maxVotesPerPoll - 1), USER_ID];
  const initial = makePoll({ answeredA: fullAnswered });
  const updated = applyVote(initial, USER_ID, ANSWER_B);
  const update = successfulUpdate(t, initial, filter => {
    assert.equal(filter.$or[0]['answers.answered'].toString(), USER_ID);
  }, ANSWER_B);
  const findOne = t.mock.method(Poll, 'findOne', async () => { throw new Error('must not need a diagnostic read'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });
  const res = createControllerResponse();

  await votePoll(request({ answerId: ANSWER_B, app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(findOne.mock.callCount(), 0);
  assert.equal(notifications.size, 0);
  assert.equal(totalVotes(updated), CONTENT_LIMITS.maxVotesPerPoll);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: CONTENT_LIMITS.maxVotesPerPoll }]);
  assert.deepEqual(emitted[0].payload.answers, [
    { id: ANSWER_A, count: CONTENT_LIMITS.maxVotesPerPoll - 1 },
    { id: ANSWER_B, count: 1 }
  ]);
});

test('selecting the same answer again at a multiple of ten is idempotent and does not notify again', async t => {
  const { app, emitted, notifications } = appWithIo();
  const initial = makePoll({
    answeredA: [OTHER_ID, USER_ID, OTHER_ID, OTHER_ID, OTHER_ID],
    answeredB: others(5)
  });
  const updated = applyVote(initial, USER_ID, ANSWER_A);
  const update = successfulUpdate(t, initial);
  const res = createControllerResponse();

  await votePoll(request({ app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(notifications.size, 0);
  assert.equal(totalVotes(updated), 10);
  assert.equal(updated.answers[0].answered.filter(id => id === USER_ID).length, 1);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: 10 }]);
  assert.deepEqual(emitted[0].payload.answers, [
    { id: ANSWER_A, count: 5 },
    { id: ANSWER_B, count: 5 }
  ]);
});

test('a genuinely new vote that raises the total to ten sends exactly one notification', async t => {
  const { app, emitted, notifications } = appWithIo();
  const initial = makePoll({ answeredA: others(9) });
  const updated = applyVote(initial, USER_ID, ANSWER_B);
  const update = successfulUpdate(t, initial, () => {}, ANSWER_B);
  const res = createControllerResponse();

  await votePoll(request({ answerId: ANSWER_B, app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal((notifications.get(OWNER_ID) || []).length, 1);
  assert.equal(emitted.filter(item => item.event === 'notification:new').length, 1);
  assert.equal(totalVotes(updated), 10);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: 10 }]);
  assert.equal(emitted.filter(item => item.event === 'poll:update').length, 1);
});

test('a hydrated Mongoose pre-image still succeeds and sends one notification at ten', async t => {
  const { app, emitted, notifications } = appWithIo();
  const initial = new Poll({
    _id: POLL_ID,
    userId: OWNER_ID,
    title: 'Fresh poll',
    dateFor: new Date(Date.now() + 86400000),
    answers: [
      { _id: ANSWER_A, answer: 'A', answered: others(9) },
      { _id: ANSWER_B, answer: 'B' }
    ]
  });
  const update = successfulUpdate(t, initial, () => {}, ANSWER_B);
  const res = createControllerResponse();

  await votePoll(request({ answerId: ANSWER_B, app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: 10 }]);
  assert.deepEqual(emitted[0].payload.answers, [
    { id: ANSWER_A, count: 9 },
    { id: ANSWER_B, count: 1 }
  ]);
  assert.equal(emitted.filter(item => item.event === 'poll:update').length, 1);
  assert.equal(notifications.get(OWNER_ID).length, 1);
  assert.equal(emitted.filter(item => item.event === 'notification:new').length, 1);
});

test('the final available slot is accepted without exceeding the max', async t => {
  const { app, emitted, notifications } = appWithIo();
  // This genuinely new vote fills the final slot and raises the total to 1000.
  const initial = makePoll({ answeredA: others(CONTENT_LIMITS.maxVotesPerPoll - 1) });
  const updated = applyVote(initial, USER_ID, ANSWER_B);
  const update = successfulUpdate(t, initial, () => {}, ANSWER_B);
  const res = createControllerResponse();

  await votePoll(request({ answerId: ANSWER_B, app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(totalVotes(updated), CONTENT_LIMITS.maxVotesPerPoll);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: CONTENT_LIMITS.maxVotesPerPoll }]);
  assert.equal(emitted.filter(item => item.event === 'poll:update').length, 1);
  // 1000 votes is a multiple of ten; the milestone notification fires.
  assert.equal(notifications.get(OWNER_ID).length, 1);
  assert.equal(notifications.get(OWNER_ID)[0].text, `${CONTENT_LIMITS.maxVotesPerPoll} votes have been cast on your poll.`);
  assert.equal(emitted.filter(item => item.event === 'notification:new').length, 1);
});

test('a new voter at capacity is rejected atomically without emitting or notifying', async t => {
  const { app, emitted, notifications } = appWithIo();
  const initial = makePoll({ answeredA: others(CONTENT_LIMITS.maxVotesPerPoll) });
  let attempts = 0;
  const update = t.mock.method(Poll, 'findOneAndUpdate', async (filter, pipeline, options) => {
    attempts += 1;
    assertAtomicFilter(filter, ANSWER_B);
    assertVotePipeline(pipeline, ANSWER_B);
    assert.equal(options.updatePipeline, true);
    return null;
  });
  const findOne = t.mock.method(Poll, 'findOne', async () => initial);
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });
  const res = createControllerResponse();

  await votePoll(request({ answerId: ANSWER_B, app }), res);

  assert.equal(attempts, 2);
  assert.equal(update.mock.callCount(), 2);
  assert.equal(findOne.mock.callCount(), 2);
  assert.deepEqual(res.jsonCalls, [{ ok: false }]);
  assert.deepEqual(res.redirects, []);
  assert.deepEqual(emitted, []);
  assert.equal(notifications.size, 0);
});

test('simulated concurrent final-slot claims allow exactly one new voter', async t => {
  const { app, emitted, notifications } = appWithIo();
  const initial = makePoll({ answeredA: others(CONTENT_LIMITS.maxVotesPerPoll - 1) });
  let stored = initial;
  const update = t.mock.method(Poll, 'findOneAndUpdate', async (filter, pipeline) => {
    const userId = filter.$or[0]['answers.answered'];
    const answerId = filter['answers._id'];
    assertAtomicFilter(filter, answerId, userId);
    assertVotePipeline(pipeline, answerId, userId);
    // MongoDB evaluates the filter and applies this write atomically. This
    // in-process mock reproduces that serialized contract; a real MongoDB
    // concurrency execution is not available in this test suite.
    if (!hasVoted(stored, userId) && totalVotes(stored) >= CONTENT_LIMITS.maxVotesPerPoll) return null;
    const before = stored;
    stored = applyVote(stored, userId, answerId);
    return before;
  });
  let reads = 0;
  const findOne = t.mock.method(Poll, 'findOne', async () => {
    reads += 1;
    return reads === 1 ? initial : stored;
  });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });

  const first = createControllerResponse();
  const second = createControllerResponse();
  await Promise.all([
    votePoll(request({ app }), first),
    votePoll(request({ answerId: ANSWER_B, user: { _id: SECOND_USER_ID, username: 'Second' }, app }), second)
  ]);

  // The winner writes once; the loser misses, retries once and is then rejected.
  assert.equal(update.mock.callCount(), 3);
  assert.equal(findOne.mock.callCount(), 2);
  assert.equal(totalVotes(stored), CONTENT_LIMITS.maxVotesPerPoll);
  assert.equal([first, second].flatMap(res => res.jsonCalls).filter(payload => payload.ok).length, 1);
  assert.equal([first, second].flatMap(res => res.jsonCalls).filter(payload => !payload.ok).length, 1);
  assert.equal(emitted.filter(item => item.event === 'poll:update').length, 1);
  // One winner fills the final slot at 1000, which is a multiple of ten.
  assert.equal(notifications.get(OWNER_ID).length, 1);
});

test('legacy missing and null answered arrays are normalized safely', async t => {
  const { app, emitted } = appWithIo();
  const initial = {
    ...makePoll(),
    answers: [
      { _id: ANSWER_A, answer: 'A', answered: null },
      { _id: ANSWER_B, answer: 'B' }
    ]
  };
  const updated = applyVote(initial, USER_ID, ANSWER_B);
  const update = successfulUpdate(t, initial, () => {}, ANSWER_B);
  const res = createControllerResponse();

  await votePoll(request({ answerId: ANSWER_B, app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(updated.answers[0].answered, []);
  assert.deepEqual(updated.answers[1].answered, [USER_ID]);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: 1 }]);
  assert.deepEqual(emitted[0].payload.answers, [
    { id: ANSWER_A, count: 0 },
    { id: ANSWER_B, count: 1 }
  ]);
});

test('a valid-format answer that is absent from the poll redirects without emitting', async t => {
  const { app, emitted } = appWithIo();
  const initial = makePoll();
  const update = t.mock.method(Poll, 'findOneAndUpdate', async (filter, pipeline) => {
    assertAtomicFilter(filter, MISSING_ANSWER);
    assertVotePipeline(pipeline, MISSING_ANSWER);
    return null;
  });
  const findOne = t.mock.method(Poll, 'findOne', async () => initial);
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });
  const res = createControllerResponse();

  await votePoll(request({ answerId: MISSING_ANSWER, app, json: false }), res);

  assert.equal(update.mock.callCount(), 2);
  assert.equal(findOne.mock.callCount(), 2);
  assert.deepEqual(res.redirects, ['/Polls']);
  assert.deepEqual(res.jsonCalls, []);
  assert.deepEqual(emitted, []);
});

test('expired and missing polls report the existing ended response without emitting', async t => {
  for (const current of [makePoll({ dateFor: new Date(0) }), null]) {
    const { app, emitted } = appWithIo();
    const update = t.mock.method(Poll, 'findOneAndUpdate', async () => null);
    const findOne = t.mock.method(Poll, 'findOne', async () => current);
    const res = createControllerResponse();

    await votePoll(request({ app }), res);

    assert.deepEqual(res.jsonCalls, [{ ok: false, error: 'Voting has ended.' }]);
    assert.deepEqual(emitted, []);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(findOne.mock.callCount(), 1);
    update.mock.restore();
    findOne.mock.restore();
  }
});

test('invalid poll or answer IDs never query MongoDB or emit', async t => {
  const { app, emitted } = appWithIo();
  const update = t.mock.method(Poll, 'findOneAndUpdate', async () => { throw new Error('must not update'); });
  const findOne = t.mock.method(Poll, 'findOne', async () => { throw new Error('must not read'); });
  const findById = t.mock.method(Poll, 'findById', async () => { throw new Error('must not load'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });

  for (const options of [
    { id: 'not-an-id' },
    { id: '0123456789abcdef0123456' },
    { answerId: 'not-an-id' },
    { answerId: '0123456789abcdef0123456' },
    { answerId: { $ne: null } },
    { answerId: [ANSWER_A] }
  ]) {
    const res = createControllerResponse();
    await votePoll(request({ ...options, app }), res);
    assert.deepEqual(res.jsonCalls, [{ ok: false }]);
  }

  assert.equal(update.mock.callCount(), 0);
  assert.equal(findOne.mock.callCount(), 0);
  assert.equal(findById.mock.callCount(), 0);
  assert.deepEqual(emitted, []);
});

test('unauthorized requests never query MongoDB or emit', async t => {
  const { app, emitted } = appWithIo();
  const update = t.mock.method(Poll, 'findOneAndUpdate', async () => { throw new Error('must not update'); });
  const findOne = t.mock.method(Poll, 'findOne', async () => { throw new Error('must not read'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });
  const res = createControllerResponse();

  await votePoll(request({ app, user: null }), res);

  assert.deepEqual(res.jsonCalls, [{ ok: false }]);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(findOne.mock.callCount(), 0);
  assert.deepEqual(emitted, []);
});

test('missing or null top-level answers fail safely without running the pipeline', async t => {
  for (const answers of [null, undefined]) {
    const { app, emitted } = appWithIo();
    const poll = { ...makePoll(), answers };
    const update = t.mock.method(Poll, 'findOneAndUpdate', async () => null);
    const findOne = t.mock.method(Poll, 'findOne', async () => poll);
    const res = createControllerResponse();

    await votePoll(request({ app }), res);

    assert.deepEqual(res.redirects, ['/Polls']);
    assert.deepEqual(res.jsonCalls, []);
    assert.deepEqual(emitted, []);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(findOne.mock.callCount(), 1);
    update.mock.restore();
    findOne.mock.restore();
  }
});

test('a lost slot race retries and preserves an existing voter changing answers', async t => {
  const { app, emitted, notifications } = appWithIo();
  const fullAnswered = [...others(CONTENT_LIMITS.maxVotesPerPoll - 1), USER_ID];
  const initial = makePoll({ answeredA: fullAnswered });
  let calls = 0;
  const update = t.mock.method(Poll, 'findOneAndUpdate', async (filter, pipeline) => {
    calls += 1;
    assertAtomicFilter(filter, ANSWER_B);
    assertVotePipeline(pipeline, ANSWER_B);
    return calls === 1 ? null : initial;
  });
  const findOne = t.mock.method(Poll, 'findOne', async () => initial);
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });
  const res = createControllerResponse();

  await votePoll(request({ answerId: ANSWER_B, app }), res);

  assert.equal(calls, 2);
  assert.equal(findOne.mock.callCount(), 1);
  assert.deepEqual(res.jsonCalls, [{ ok: true, total: CONTENT_LIMITS.maxVotesPerPoll }]);
  assert.equal(emitted.filter(item => item.event === 'poll:update').length, 1);
  assert.equal(notifications.size, 0);
});

test('an unexpected atomic write failure returns an error without success events', async t => {
  const { app, emitted, notifications } = appWithIo();
  const update = t.mock.method(Poll, 'findOneAndUpdate', async () => { throw new Error('database failure'); });
  t.after(() => update.mock.restore());
  const res = createControllerResponse();

  await votePoll(request({ app }), res);

  assert.deepEqual(res.statusCalls, [500]);
  assert.equal(res.renderCalls[0].locals.error, 'Unable to record your vote.');
  assert.deepEqual(emitted, []);
  assert.equal(notifications.size, 0);
});

test('successful HTML votes preserve the local referrer redirect', async t => {
  const { app, emitted } = appWithIo();
  const initial = makePoll();
  const update = successfulUpdate(t, initial);
  t.after(() => update.mock.restore());
  const res = createControllerResponse();

  await votePoll(request({ app, json: false, referrer: '/Polls?x=1' }), res);

  assert.deepEqual(res.redirects, ['/Polls?x=1']);
  assert.deepEqual(res.jsonCalls, []);
  assert.equal(emitted.length, 1);
});
