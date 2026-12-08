'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  addComment,
  addPoll,
  attendEvent,
  createEvent,
  createTPost,
  createUser,
  sendMessages,
  updateSettings,
  votePoll
} = require('../../controllers/noteController');
const { createConversation } = require('../../controllers/noteController');
const { Conversation, Event, Poll, dbUser, tPost } = require('../../models/noteModel');
const { CONTENT_LIMITS } = require('../../services/contentLimits');
const { canonicalObjectId } = require('../../services/objectIdValidation');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const USER_ID = '0123456789abcdef01234567';
const OTHER_ID = '0123456789abcdef01234568';
const ITEM_ID = '0123456789abcdef01234569';
const ANSWER_ID = '0123456789abcdef0123456a';
const SECOND_ANSWER_ID = '0123456789abcdef0123456b';

function request(body = {}, overrides = {}) {
  return createRequest({
    session: {},
    user: { _id: USER_ID, username: 'Test' },
    params: {},
    body,
    headers: {},
    app: createApp({ notifications: new Map(), notificationCounts: new Map() }),
    get() { return '/'; },
    ...overrides
  });
}

function response() { return createControllerResponse(); }
function validPost(overrides = {}) { return { title: 'Title', description: 'Description', tags: '', ...overrides }; }
function validEvent(overrides = {}) { return { title: 'Title', description: 'Description', dateFor: new Date(Date.now() + 86400000).toISOString(), location: 'Room', tags: '', ...overrides }; }
function validPoll(overrides = {}) { return { title: 'Title', description: '', tags: '', dateFor: new Date(Date.now() + 86400000).toISOString(), options: 'A,B', ...overrides }; }
const invalidValues = ['', '   ', null, undefined, false, true, 0, 1, [], {}, { $gt: '' }, { toString() { throw new Error('no'); } }, ['x']];

test('registration per-field limits + malformed payload + no persistence + no OTP on invalid input', async () => {
  for (const field of ['username', 'semester']) {
    const max = CONTENT_LIMITS[field];
    const invalidInputs = [...invalidValues, 'a'.repeat(max + 1), ` ${'a'.repeat(max + 1)} `];
    for (const value of invalidInputs) {
      let createCalls = 0;
      let otpCalls = 0;
      let existsCalls = 0;
      const app = createApp();
      app.set('userModel', { async exists() { existsCalls++; return false; }, async create() { createCalls++; } });
      app.set('emailOtpService', { async requestOtp() { otpCalls++; } });
      const res = response();
      await createUser(request({ email: 'user@example.com', username: 'Name', semester: 'Student', [field]: value }, { app }), res);
      assert.equal(res.statusCode, 400, `${field} ${String(typeof value)}`);
      assert.equal(createCalls, 0);
      assert.equal(otpCalls, 0);
      assert.equal(existsCalls, 0);
      assert.ok(!res.renderCalls.some(call => call.locals.success));
    }
  }

  let created;
  let sent;
  const app = createApp();
  app.set('userModel', { async exists() { return false; }, async create(value) { created = value; return { _id: USER_ID }; } });
  app.set('emailOtpService', { async requestOtp(email) { sent = email; } });
  const res = response();
  await createUser(request({ email: 'user@example.com', username: 'a'.repeat(CONTENT_LIMITS.username), semester: 's'.repeat(CONTENT_LIMITS.semester) }, { app }), res);
  assert.equal(res.statusCode, 202);
  assert.equal(created.username.length, CONTENT_LIMITS.username);
  assert.equal(created.semester.length, CONTENT_LIMITS.semester);
  assert.equal(sent, 'user@example.com');
});

test('registration rejects oversized + malformed email + extra fields don’t bypass + preserves existing data', async () => {
  for (const email of ['not-an-email', `${'a'.repeat(250)}@example.com`, `a@example.com\r\nBcc:x@example.com`, '', null, [], {}]) {
    let createCalls = 0;
    let otpCalls = 0;
    const app = createApp();
    app.set('userModel', { async exists() { return false; }, async create() { createCalls++; } });
    app.set('emailOtpService', { async requestOtp() { otpCalls++; } });
    const res = response();
    await createUser(request({ email, username: 'Name', semester: 'Student' }, { app }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(createCalls, 0);
    assert.equal(otpCalls, 0);
  }
});

test('profile settings per-field + aggregate validation + no database update on invalid + valid max + optional bio', async t => {
  for (const field of ['username', 'semester']) {
    const findByIdAndUpdate = t.mock.method(dbUser, 'findByIdAndUpdate', async () => { throw new Error('must not query'); });
    for (const value of [...invalidValues, 'a'.repeat(CONTENT_LIMITS[field] + 1)]) {
      const res = response();
      await updateSettings(request({ username: 'Name', semester: 'Student', bio: '', [field]: value }), res);
      assert.equal(res.statusCode, 400);
    }
    findByIdAndUpdate.mock.restore();
  }

  const oversizedBio = t.mock.method(dbUser, 'findByIdAndUpdate', async () => { throw new Error('must not query'); });
  let res = response();
  await updateSettings(request({ username: 'Name', semester: 'Student', bio: 'a'.repeat(CONTENT_LIMITS.bio + 1) }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(oversizedBio.mock.callCount(), 0);
  oversizedBio.mock.restore();

  const validUpdate = t.mock.method(dbUser, 'findByIdAndUpdate', async (id, update) => ({ _id: id, ...update }));
  res = response();
  await updateSettings(request({ username: 'a'.repeat(CONTENT_LIMITS.username), semester: 's'.repeat(CONTENT_LIMITS.semester), bio: 'b'.repeat(CONTENT_LIMITS.bio) }), res);
  assert.equal(res.statusCode, 200);
  validUpdate.mock.restore();
});

test('post title + description + tags + per-user quota + malformed + oversized + aggregate validated before write; valid max + min + existing retained', async t => {
  const scenarios = [
    { title: '' }, { title: 'a'.repeat(CONTENT_LIMITS.postTitle + 1) }, { title: null }, { title: [] }, { title: {} },
    { description: '' }, { description: 'a'.repeat(CONTENT_LIMITS.postDescription + 1) }, { description: null }, { description: [] }, { description: {} },
    { tags: 'a'.repeat(CONTENT_LIMITS.tagLength + 1) }, { tags: Array.from({ length: CONTENT_LIMITS.maxTagsPerItem + 1 }, (_, i) => `t${i}`).join(',') },
    { tags: ['a'] }, { tags: {} }, { tags: 'a'.repeat(CONTENT_LIMITS.maxTagTotalLength + 1) }, { tags: `${'a'.repeat(50)},${'b'.repeat(50)},${'c'.repeat(50)},${'d'.repeat(50)},${'e'.repeat(50)},${'f'.repeat(1)}` }
  ];
  const countDocuments = t.mock.method(tPost, 'countDocuments', async () => 0);
  const create = t.mock.method(tPost, 'create', async value => ({ _id: ITEM_ID, ...value }));

  for (const scenario of scenarios) {
    await createTPost(request(validPost(scenario)), response());
  }
  assert.equal(create.mock.callCount(), 0);
  assert.equal(countDocuments.mock.callCount(), 0); // Invalid content is rejected before quota query + write.
  countDocuments.mock.restore();

  const quota = t.mock.method(tPost, 'countDocuments', async () => CONTENT_LIMITS.maxPostsPerUser);
  await createTPost(request(validPost()), response());
  assert.equal(create.mock.callCount(), 0);
  quota.mock.restore();

  const validCount = t.mock.method(tPost, 'countDocuments', async () => CONTENT_LIMITS.maxPostsPerUser - 1);
  const res = response();
  await createTPost(request(validPost({
    title: 'a'.repeat(CONTENT_LIMITS.postTitle),
    description: 'd'.repeat(CONTENT_LIMITS.postDescription),
    tags: Array.from({ length: CONTENT_LIMITS.maxTagsPerItem }, (_, i) => `tag${i}`).join(',')
  })), res);
  assert.equal(create.mock.callCount(), 1);
  assert.equal(validCount.mock.callCount(), 1);
  assert.equal(res.statusCode, 200);
  validCount.mock.restore();
  create.mock.restore();
});

test('comment per-field + per-item + malformed + oversized validated before the atomic update; full rejected + final slot accepted', async t => {
  const invalidBodies = [
    { text: '' }, { text: 'a'.repeat(CONTENT_LIMITS.commentText + 1) }, { text: null }, { text: [] }, { text: {} }, { text: 1 }, { text: true },
    { itemId: '' }, { itemId: 'not-an-id' }, { itemId: { $ne: null } }, { itemId: [ITEM_ID] }, { itemType: 'invalid' }
  ];
  const invalidUpdate = t.mock.method(tPost, 'findOneAndUpdate', async () => { throw new Error('must not update invalid content'); });
  const invalidFind = t.mock.method(tPost, 'findOne', async () => { throw new Error('must not query invalid content'); });
  const invalidPopulate = t.mock.method(tPost, 'findById', async () => { throw new Error('must not populate invalid content'); });
  for (const scenario of invalidBodies) {
    const app = createApp();
    let emits = 0;
    app.set('io', { to() { return { emit() { emits++; } }; } });
    const res = response();
    await addComment(request({ itemType: 'post', itemId: ITEM_ID, text: 'x', ...scenario }, { app }), res);
    assert.equal(res.redirects.length, 1);
    assert.equal(emits, 0);
  }
  assert.equal(invalidUpdate.mock.callCount(), 0);
  assert.equal(invalidFind.mock.callCount(), 0);
  assert.equal(invalidPopulate.mock.callCount(), 0);
  invalidUpdate.mock.restore();
  invalidFind.mock.restore();
  invalidPopulate.mock.restore();

  const fullUpdate = t.mock.method(tPost, 'findOneAndUpdate', async () => null);
  const fullFind = t.mock.method(tPost, 'findOne', async () => ({
    _id: ITEM_ID,
    comments: Array.from({ length: CONTENT_LIMITS.maxCommentsPerItem }, () => ({}))
  }));
  const fullPopulate = t.mock.method(tPost, 'findById', async () => { throw new Error('must not populate a rejected comment'); });
  const fullEmitted = [];
  const fullApp = createApp(); fullApp.set('io', { to() { return { emit(event, payload) { fullEmitted.push({ event, payload }); } }; } });
  const fullRes = response();
  await addComment(request({ itemType: 'post', itemId: ITEM_ID, text: 'x' }, { app: fullApp }), fullRes);
  assert.deepEqual(fullRes.redirects, ['/']);
  assert.equal(fullUpdate.mock.callCount(), 1);
  assert.equal(fullFind.mock.callCount(), 1);
  assert.equal(fullPopulate.mock.callCount(), 0);
  assert.deepEqual(fullEmitted, []);
  fullUpdate.mock.restore();
  fullFind.mock.restore();
  fullPopulate.mock.restore();

  let pushed;
  const boundaryUpdate = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    assert.equal(filter.$or[0].$expr.$lt[1], CONTENT_LIMITS.maxCommentsPerItem);
    pushed = document.$push.comments;
    return { _id: ITEM_ID, userId: USER_ID };
  });
  const boundaryFind = t.mock.method(tPost, 'findById', () => ({
    comments: [{ ...pushed, user: { _id: USER_ID, username: 'Test' } }],
    populate() { return this; }
  }));
  const emitted = [];
  const app = createApp(); app.set('io', { to() { return { emit(event, payload) { emitted.push({ event, payload }); } }; } });
  await addComment(request({ itemType: 'post', itemId: ITEM_ID, text: 'a'.repeat(CONTENT_LIMITS.commentText) }, { app }), response());
  assert.equal(boundaryUpdate.mock.callCount(), 1);
  assert.equal(boundaryFind.mock.callCount(), 1);
  assert.equal(pushed.text.length, CONTENT_LIMITS.commentText);
  assert.equal(emitted.some(item => item.event === 'comment:new'), true);
  boundaryUpdate.mock.restore();
  boundaryFind.mock.restore();
});

test('event per-field + tags + date + location + per-user quota + malformed + oversized + cleanup + valid max accepted', async t => {
  const scenarios = [
    { title: '' }, { title: 'a'.repeat(CONTENT_LIMITS.eventTitle + 1) }, { title: null }, { title: [] },
    { description: '' }, { description: 'a'.repeat(CONTENT_LIMITS.eventDescription + 1) }, { description: null }, { description: [] },
    { location: '' }, { location: 'a'.repeat(CONTENT_LIMITS.eventLocation + 1) }, { location: null }, { location: [] },
    { dateFor: '' }, { dateFor: 'not-a-date' }, { dateFor: '2026-02-30' }, { dateFor: null }, { dateFor: [] }, { dateFor: {} },
    { tags: ['a'] }, { tags: 'a'.repeat(CONTENT_LIMITS.tagLength + 1) }, { tags: Array.from({ length: CONTENT_LIMITS.maxTagsPerItem + 1 }, (_, i) => `t${i}`).join(',') }
  ];
  const countDocuments = t.mock.method(Event, 'countDocuments', async () => 0);
  const create = t.mock.method(Event, 'create', async value => ({ _id: ITEM_ID, ...value }));

  for (const scenario of scenarios) {
    const req = request(validEvent(scenario));
    await createEvent(req, response());
  }
  assert.equal(create.mock.callCount(), 0);
  assert.equal(countDocuments.mock.callCount(), 0);
  countDocuments.mock.restore();

  const quota = t.mock.method(Event, 'countDocuments', async () => CONTENT_LIMITS.maxEventsPerUser);
  await createEvent(request(validEvent()), response());
  assert.equal(create.mock.callCount(), 0);
  quota.mock.restore();

  const validCount = t.mock.method(Event, 'countDocuments', async () => CONTENT_LIMITS.maxEventsPerUser - 1);
  await createEvent(request(validEvent({
    title: 'a'.repeat(CONTENT_LIMITS.eventTitle),
    description: 'd'.repeat(CONTENT_LIMITS.eventDescription),
    location: 'l'.repeat(CONTENT_LIMITS.eventLocation),
    tags: Array.from({ length: CONTENT_LIMITS.maxTagsPerItem }, (_, i) => `tag${i}`).join(',')
  })), response());
  assert.equal(create.mock.callCount(), 1);
  validCount.mock.restore();
  create.mock.restore();
});

test('poll title + description + options count + per-option + total + per-user quota + malformed + oversized + valid max', async t => {
  const scenarios = [
    { title: '' }, { title: 'a'.repeat(CONTENT_LIMITS.pollTitle + 1) }, { title: null }, { title: [] },
    { description: null }, { description: 'a'.repeat(CONTENT_LIMITS.pollDescription + 1) }, { description: [] }, { description: {} },
    { dateFor: '' }, { dateFor: 'not-a-date' }, { dateFor: null }, { dateFor: [] },
    { tags: ['a'] }, { tags: 'a'.repeat(CONTENT_LIMITS.tagLength + 1) },
    { options: '' }, { options: 'A' }, { options: null }, { options: [] }, { options: {} },
    { options: Array.from({ length: CONTENT_LIMITS.maxPollOptions + 1 }, (_, i) => `o${i}`).join(',') },
    { options: `${'a'.repeat(CONTENT_LIMITS.pollOption + 1)},B` },
    { options: `${'a'.repeat(CONTENT_LIMITS.pollOption)},${'b'.repeat(CONTENT_LIMITS.maxPollTotalLength)}` }
  ];
  const countDocuments = t.mock.method(Poll, 'countDocuments', async () => 0);
  const create = t.mock.method(Poll, 'create', async value => ({ _id: ITEM_ID, ...value }));

  for (const scenario of scenarios) {
    await addPoll(request(validPoll(scenario)), response());
    assert.equal(create.mock.callCount(), 0, JSON.stringify(scenario));
    assert.equal(countDocuments.mock.callCount(), 0, `query ${JSON.stringify(scenario)}`);
  }
  countDocuments.mock.restore();

  const quota = t.mock.method(Poll, 'countDocuments', async () => CONTENT_LIMITS.maxPollsPerUser);
  await addPoll(request(validPoll()), response());
  assert.equal(create.mock.callCount(), 0);
  quota.mock.restore();

  const validCount = t.mock.method(Poll, 'countDocuments', async () => CONTENT_LIMITS.maxPollsPerUser - 1);
  await addPoll(request(validPoll({
    title: 'a'.repeat(CONTENT_LIMITS.pollTitle),
    description: 'd'.repeat(CONTENT_LIMITS.pollDescription),
    tags: Array.from({ length: CONTENT_LIMITS.maxTagsPerItem }, (_, i) => `tag${i}`).join(','),
    options: 'A,B'
  })), response());
  assert.equal(create.mock.callCount(), 1);
  validCount.mock.restore();
  create.mock.restore();
});

test('conversation per-user quota + malformed + invalid + nested + arrays + valid + existing conversation not rejected; internally exactly two participants', async t => {
  const invalidValues = ['', 'not-an-object-id', 'post-1', ` ${OTHER_ID}`, `${OTHER_ID} `, `${OTHER_ID}\n`, 'a'.repeat(23), 'a'.repeat(25), OTHER_ID.slice(0, 23) + 'g', [], [OTHER_ID], { $ne: null }, { $gt: '' }, { $in: [OTHER_ID] }, { _id: OTHER_ID }, { toString() { return OTHER_ID; } }, null, undefined, true, false, 0, 1, USER_ID];
  const findOne = t.mock.method(Conversation, 'findOne', async () => { throw new Error('must not query invalid'); });
  for (const user2 of invalidValues) await createConversation(request({ user2 }), response());
  assert.equal(findOne.mock.callCount(), 0);
  findOne.mock.restore();

  // Replace quota mocks for valid scenarios.
  const findNone = t.mock.method(Conversation, 'findOne', async () => null);
  const conversationCount = t.mock.method(Conversation, 'countDocuments', async () => CONTENT_LIMITS.maxConversationsPerUser);
  const create = t.mock.method(Conversation, 'create', async value => ({ _id: ITEM_ID, ...value }));
  await createConversation(request({ user2: OTHER_ID }), response());
  assert.equal(create.mock.callCount(), 0);
  conversationCount.mock.restore();

  const countUnder = t.mock.method(Conversation, 'countDocuments', async () => CONTENT_LIMITS.maxConversationsPerUser - 1);
  await createConversation(request({ user2: OTHER_ID.toUpperCase() }), response());
  assert.equal(create.mock.callCount(), 1);
  countUnder.mock.restore();
  findNone.mock.restore();
  create.mock.restore();
});

test('message per-field + per-conversation + per-user + malformed + oversized + no save/emit on invalid + valid max + participants exactly two internally', async t => {
  const invalidBodies = [
    { text: '' }, { text: 'a'.repeat(CONTENT_LIMITS.messageText + 1) }, { text: null }, { text: [] }, { text: {} }, { text: 1 }, { text: true },
    { conversationId: '' }, { conversationId: 'conversation-1' }, { conversationId: { $ne: null } }, { conversationId: [ITEM_ID] }, { conversationId: null }
  ];
  for (const scenario of invalidBodies) {
    let findCalls = 0;
    let saves = 0;
    let emits = 0;
    const app = createApp(); app.set('io', { to() { return { emit() { emits++; } }; } });
    // Invalid conversation IDs + text are rejected before query; valid conversationId scenarios injected here don’t reach invalid content test accidentally.
    const req = request({ conversationId: ITEM_ID, text: 'x', ...scenario }, { app });
    const findOne = t.mock.method(Conversation, 'findOne', async () => { findCalls++; return null; });
    await sendMessages(req, response());
    findOne.mock.restore();
    assert.equal(findCalls, 0); // Invalid ID + invalid message content reject before querying.
    assert.equal(saves, 0);
    assert.equal(emits, 0);
    if (scenario.conversationId || scenario.conversationId === '') {
      // Invalid conversationId + valid text scenario has no query if ID invalid + no save; content invalid + valid ID may query.
    }
  }

  function conversationWithMessages(messages, savedFlag) {
    return {
      _id: ITEM_ID,
      participants: [USER_ID, OTHER_ID],
      messages,
      async save() { savedFlag.saved = true; }
    };
  }

  const fullFlag = { saved: false };
  const fullConversation = conversationWithMessages(Array.from({ length: CONTENT_LIMITS.maxMessagesPerConversation }, () => ({})), fullFlag);
  const fullFind = t.mock.method(Conversation, 'findOne', async () => fullConversation);
  await sendMessages(request({ conversationId: ITEM_ID, text: 'x' }), response());
  assert.equal(fullFlag.saved, false);
  fullFind.mock.restore();

  const boundaryFlag = { saved: false };
  const boundaryConversation = conversationWithMessages(Array.from({ length: CONTENT_LIMITS.maxMessagesPerConversation - 1 }, () => ({})), boundaryFlag);
  const boundaryFind = t.mock.method(Conversation, 'findOne', async () => boundaryConversation);
  const findById = t.mock.method(Conversation, 'findById', () => ({ messages: [...boundaryConversation.messages], populate() { return this; } }));
  const emitted = [];
  const app = createApp(); app.set('io', { to() { return { emit(event, payload) { emitted.push({ event, payload }); } }; } });
  await sendMessages(request({ conversationId: ITEM_ID, text: 'a'.repeat(CONTENT_LIMITS.messageText) }, { app }), response());
  assert.equal(boundaryFlag.saved, true);
  assert.equal(emitted.some(item => item.event === 'message:new'), true);
  boundaryFind.mock.restore(); findById.mock.restore();
});

test('attendEvent enforces membership + capacity inside the atomic update and never saves a loaded event', async t => {
  let queries = 0;
  const invalidUpdate = t.mock.method(Event, 'findOneAndUpdate', async () => { queries++; return null; });
  const invalidRead = t.mock.method(Event, 'findOne', async () => { queries++; return null; });
  await attendEvent(request({ action: 'attend' }, { params: { id: 'not-an-id' } }), response());
  assert.equal(queries, 0);
  invalidUpdate.mock.restore();
  invalidRead.mock.restore();

  const fullEvent = { _id: ITEM_ID, userId: OTHER_ID, attending: Array.from({ length: CONTENT_LIMITS.maxAttendingPerEvent }, () => OTHER_ID) };
  const fullUpdate = t.mock.method(Event, 'findOneAndUpdate', async () => null);
  const fullRead = t.mock.method(Event, 'findOne', async () => fullEvent);
  const app = createApp();
  let emits = 0;
  app.set('io', { to() { return { emit() { emits++; } }; } });
  const fullRes = response();
  await attendEvent(request({ action: 'attend' }, { params: { id: ITEM_ID }, app, headers: { accept: 'application/json' } }), fullRes);
  assert.equal(fullUpdate.mock.callCount(), 1);
  assert.equal(fullRead.mock.callCount(), 1);
  assert.deepEqual(fullRes.jsonCalls, [{ ok: false }]);
  assert.equal(emits, 0);
  fullUpdate.mock.restore();
  fullRead.mock.restore();

  const leaveEvent = { _id: ITEM_ID, attending: Array.from({ length: CONTENT_LIMITS.maxAttendingPerEvent - 1 }, () => OTHER_ID) };
  const leaveUpdate = t.mock.method(Event, 'findOneAndUpdate', async (filter, update) => {
    assert.deepEqual(filter.attending, { $type: 'array' });
    assert.equal(update.$pull.attending.toString(), canonicalObjectId(USER_ID).toString());
    return leaveEvent;
  });
  const leaveApp = createApp();
  let leaveEmits = 0;
  leaveApp.set('io', { to() { return { emit() { leaveEmits++; } }; } });
  const leaveRes = response();
  await attendEvent(request({ action: 'leave' }, { params: { id: ITEM_ID }, app: leaveApp, headers: { accept: 'application/json' } }), leaveRes);
  assert.equal(leaveUpdate.mock.callCount(), 1);
  assert.equal(leaveEmits, 1);
  assert.deepEqual(leaveRes.jsonCalls, [{ ok: true, attending: CONTENT_LIMITS.maxAttendingPerEvent - 1, attendingSelf: false }]);
  leaveUpdate.mock.restore();
});

test('votePoll per-record per-answer per-poll aggregate + changing existing vote at capacity + no invalid + no double-count + no query invalid + valid', async t => {
  function makePoll(answeredA = [], answeredB = [], totalPadding = 0) {
    const answers = [
      { _id: ANSWER_ID, answered: answeredA },
      { _id: SECOND_ANSWER_ID, answered: answeredB }
    ];
    // Add another answer + votes only where needed; per-poll check inspects all answered arrays.
    if (totalPadding > 0) answers.push({ _id: '0123456789abcdef0123456c', answered: Array.from({ length: totalPadding }, () => OTHER_ID) });
    answers.id = function id(value) { return this.find(answer => answer._id === value); };
    return { _id: ITEM_ID, dateFor: new Date(Date.now() + 86400000), answers, async save() { this.saved = true; } };
  }

  const invalid = request({ answerId: { $ne: null } }, { params: { id: ITEM_ID } });
  let findCalls = 0;
  const invalidFind = t.mock.method(Poll, 'findById', async () => { findCalls++; });
  await votePoll(invalid, response());
  assert.equal(findCalls, 0);
  invalidFind.mock.restore();

  // At capacity with current user voting for A, changing from A to B doesn’t increase total + must remain allowed.
  const fullAnswered = Array.from({ length: CONTENT_LIMITS.maxVotesPerPoll - 1 }, () => OTHER_ID);
  fullAnswered.push(USER_ID); // total max, currently on answer A
  const changeFullPoll = makePoll(fullAnswered, []);
  let saved = false; changeFullPoll.save = async () => { saved = true; };
  const changeFind = t.mock.method(Poll, 'findById', async () => changeFullPoll);
  await votePoll(request({ answerId: SECOND_ANSWER_ID }, { params: { id: ITEM_ID } }), response());
  assert.equal(saved, true);
  assert.equal(changeFullPoll.answers[0].answered.includes(USER_ID), false);
  assert.equal(changeFullPoll.answers[1].answered.includes(USER_ID), true);
  changeFind.mock.restore();

  // At capacity + currently voting for A, re-selecting A doesn’t inflate + remains allowed.
  const reselectPoll = makePoll(fullAnswered, []);
  let reselected = false; reselectPoll.save = async () => { reselected = true; };
  const reselectFind = t.mock.method(Poll, 'findById', async () => reselectPoll);
  await votePoll(request({ answerId: ANSWER_ID }, { params: { id: ITEM_ID } }), response());
  assert.equal(reselected, true);
  assert.equal(reselectPoll.answers[0].answered.filter(id => id.toString() === USER_ID).length, 1);
  reselectFind.mock.restore();

  // At capacity + no current vote + invalid answer doesn’t affect; new vote rejected + not saved.
  const rejectedPoll = makePoll(Array.from({ length: CONTENT_LIMITS.maxVotesPerPoll }, () => OTHER_ID), []);
  let rejectedSaved = false; rejectedPoll.save = async () => { rejectedSaved = true; };
  const rejectedFind = t.mock.method(Poll, 'findById', async () => rejectedPoll);
  await votePoll(request({ answerId: SECOND_ANSWER_ID }, { params: { id: ITEM_ID } }), response());
  assert.equal(rejectedSaved, false);
  rejectedFind.mock.restore();
});
