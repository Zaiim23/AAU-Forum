'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { attendEvent } = require('../../controllers/noteController');
const { Event } = require('../../models/noteModel');
const { CONTENT_LIMITS } = require('../../services/contentLimits');
const { canonicalObjectId } = require('../../services/objectIdValidation');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const EVENT_ID = '0123456789abcdef01234569';
const OWNER_ID = '0123456789abcdef01234568';
const USER_ID = '0123456789abcdef01234567';
const OTHER_ID = '0123456789abcdef0123456a';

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

function request({ action = 'attend', id = EVENT_ID, app, user = { _id: USER_ID, username: 'Test' } } = {}) {
  return createRequest({
    session: {},
    user,
    params: { id },
    body: action === null ? {} : { action },
    headers: { accept: 'application/json' },
    app,
    get() { return '/Events'; }
  });
}

function mockUpdate(t, results) {
  const calls = [];
  const queue = [...results];
  const mock = t.mock.method(Event, 'findOneAndUpdate', async (...args) => {
    calls.push(args);
    return queue.length > 1 ? queue.shift() : queue[0];
  });
  t.after(() => mock.mock.restore());
  return calls;
}

function mockFindOne(t, result) {
  const calls = [];
  const mock = t.mock.method(Event, 'findOne', async (...args) => {
    calls.push(args);
    return result;
  });
  t.after(() => mock.mock.restore());
  return calls;
}

function attendees(length, first = OTHER_ID) {
  const list = Array.from({ length }, () => OTHER_ID);
  if (length > 0) list[0] = first;
  return list;
}

test('first attend uses one atomic $addToSet guarded by membership + capacity, never load-modify-save', async t => {
  const { app, emitted } = appWithIo();
  const calls = mockUpdate(t, [{ _id: EVENT_ID, userId: OWNER_ID, attending: [OTHER_ID] }]);
  const findById = t.mock.method(Event, 'findById', async () => { throw new Error('must not load an event'); });
  const save = t.mock.method(Event.prototype, 'save', async () => { throw new Error('must not save an event'); });
  t.after(() => { findById.mock.restore(); save.mock.restore(); });
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.equal(findById.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(calls.length, 1);

  const [filter, update, options] = calls[0];
  assert.equal(filter._id.toString(), EVENT_ID);
  assert.equal(filter.$or.length, 3);
  assert.equal(filter.$or[0].attending.toString(), USER_ID);
  assert.deepEqual(filter.$or[1].attending, { $type: 'array' });
  const capacity = filter.$or[1].$expr.$lt[0];
  assert.deepEqual(capacity.$cond[0], { $isArray: '$attending' });
  assert.deepEqual(capacity.$cond[1], { $size: '$attending' });
  assert.equal(capacity.$cond[2], 0);
  assert.equal(filter.$or[1].$expr.$lt[1], CONTENT_LIMITS.maxAttendingPerEvent);
  assert.deepEqual(filter.$or[2], { attending: { $exists: false } });

  assert.deepEqual(Object.keys(update), ['$addToSet']);
  assert.equal(update.$addToSet.attending.toString(), USER_ID);
  assert.equal(update.$push, undefined);
  assert.equal(update.$set, undefined);
  assert.deepEqual(update.$pull, undefined);

  assert.equal(options.returnDocument, 'before');
  assert.equal(options.projection.attending, 1);
  assert.equal(options.projection.userId, 1);

  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 2, attendingSelf: true }]);
  assert.deepEqual(emitted, [{
    room: `event:${EVENT_ID}`,
    event: 'event:attendance',
    payload: { id: EVENT_ID, count: 2 }
  }]);
});

test('repeated attend is a successful no-op even when the event is full', async t => {
  const { app, emitted, notifications, notificationCounts } = appWithIo();
  const calls = mockUpdate(t, [{ _id: EVENT_ID, userId: OWNER_ID, attending: attendees(CONTENT_LIMITS.maxAttendingPerEvent, USER_ID) }]);
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].$or[0].attending.toString(), USER_ID);
  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: CONTENT_LIMITS.maxAttendingPerEvent, attendingSelf: true }]);
  assert.deepEqual(emitted[0].payload, { id: EVENT_ID, count: CONTENT_LIMITS.maxAttendingPerEvent });
  // A repeat attend is not a new participant, so it must not notify the owner at each multiple of ten.
  assert.equal(notifications.size, 0);
  assert.equal(notificationCounts.size, 0);
});

test('a new attendee is rejected when the stored array is already at capacity', async t => {
  const { app, emitted } = appWithIo();
  const calls = mockUpdate(t, [null]);
  const reads = mockFindOne(t, { _id: EVENT_ID, userId: OWNER_ID, attending: attendees(CONTENT_LIMITS.maxAttendingPerEvent) });
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.equal(calls.length, 1);
  assert.equal(reads.length, 1);
  assert.equal(reads[0][0]._id.toString(), EVENT_ID);
  assert.deepEqual(res.jsonCalls, [{ ok: false }]);
  assert.deepEqual(emitted, []);
});

test('a new attendee fills the final slot when 999 are already attending', async t => {
  const { app, notifications } = appWithIo();
  mockUpdate(t, [{ _id: EVENT_ID, userId: OWNER_ID, attending: attendees(999) }]);
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.deepEqual(res.jsonCalls, [{
    ok: true,
    attending: CONTENT_LIMITS.maxAttendingPerEvent,
    attendingSelf: true
  }]);
  assert.equal(notifications.get(OWNER_ID).length, 1);
});

test('missing events redirect without emitting or leaking an internal error', async t => {
  const { app, emitted } = appWithIo();
  mockUpdate(t, [null]);
  mockFindOne(t, null);
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.deepEqual(res.redirects, ['/Events']);
  assert.deepEqual(res.jsonCalls, []);
  assert.deepEqual(emitted, []);
  assert.deepEqual(res.renderCalls, []);
});

test('leave uses one atomic $pull and returns the post-pull count', async t => {
  const { app, emitted } = appWithIo();
  const calls = mockUpdate(t, [{ _id: EVENT_ID, attending: [OTHER_ID] }]);
  const res = createControllerResponse();

  await attendEvent(request({ action: 'leave', app }), res);

  assert.equal(calls.length, 1);
  const [filter, update, options] = calls[0];
  assert.equal(filter._id.toString(), EVENT_ID);
  assert.deepEqual(filter.attending, { $type: 'array' });
  assert.deepEqual(Object.keys(update), ['$pull']);
  assert.equal(update.$pull.attending.toString(), USER_ID);
  assert.equal(update.$set, undefined);
  assert.equal(update.$addToSet, undefined);
  assert.equal(options.returnDocument, 'after');
  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 1, attendingSelf: false }]);
  assert.deepEqual(emitted[0].payload, { id: EVENT_ID, count: 1 });
});

test('repeated leave is harmless and reports the unchanged count', async t => {
  const { app } = appWithIo();
  mockUpdate(t, [{ _id: EVENT_ID, attending: [] }]);
  const res = createControllerResponse();

  await attendEvent(request({ action: 'leave', app }), res);

  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 0, attendingSelf: false }]);
});

test('leave at exactly 1000 attendees is allowed and reports 999', async t => {
  const { app } = appWithIo();
  const calls = mockUpdate(t, [{ _id: EVENT_ID, attending: attendees(999) }]);
  const res = createControllerResponse();

  await attendEvent(request({ action: 'leave', app }), res);

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].$expr, undefined); // Leaving never applies the capacity check.
  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 999, attendingSelf: false }]);
});

test('leaving a missing event redirects safely without emitting', async t => {
  const { app, emitted } = appWithIo();
  mockUpdate(t, [null]);
  mockFindOne(t, null);
  const res = createControllerResponse();

  await attendEvent(request({ action: 'leave', app }), res);

  assert.deepEqual(res.redirects, ['/Events']);
  assert.deepEqual(emitted, []);
});

test('legacy null attendance is initialised atomically before the add completes', async t => {
  const { app } = appWithIo();
  const calls = mockUpdate(t, [
    null,
    { _id: EVENT_ID, userId: OWNER_ID, attending: [canonicalObjectId(USER_ID)] }
  ]);
  mockFindOne(t, { _id: EVENT_ID, userId: OWNER_ID, attending: null });
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.equal(calls.length, 2);
  assert.equal(calls[1][0]._id.toString(), EVENT_ID);
  assert.equal(calls[1][0].attending, null);
  assert.deepEqual(Object.keys(calls[1][1]), ['$set']);
  assert.equal(calls[1][1].$set.attending[0].toString(), USER_ID);
  assert.equal(calls[1][2].returnDocument, 'after');
  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 1, attendingSelf: true }]);
});

test('legacy-null repair race retries $addToSet without overwriting the initialised array', async t => {
  const { app, emitted } = appWithIo();
  const retryEvent = {
    _id: EVENT_ID,
    userId: OWNER_ID,
    attending: [canonicalObjectId(OTHER_ID), canonicalObjectId(USER_ID)]
  };
  const calls = mockUpdate(t, [
    null, // First atomic $addToSet finds no match.
    null, // Guarded $set loses to another request that initialised the array and added this user.
    // Its pre-image therefore already has both ids; the retry is an idempotent $addToSet no-op.
    retryEvent
  ]);
  const reads = mockFindOne(t, { _id: EVENT_ID, userId: OWNER_ID, attending: null });
  const findById = t.mock.method(Event, 'findById', async () => { throw new Error('must not load an event'); });
  const save = t.mock.method(Event.prototype, 'save', async () => { throw new Error('must not save an event'); });
  t.after(() => { findById.mock.restore(); save.mock.restore(); });
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.equal(findById.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(calls.length, 3);
  assert.equal(reads.length, 1);
  assert.equal(reads[0][0]._id.toString(), EVENT_ID);

  // Step 1 is the guarded atomic add, not a $set/$push.
  const [initialFilter, initialUpdate, initialOptions] = calls[0];
  assert.equal(initialFilter.$or.length, 3);
  assert.equal(initialFilter.$or[0].attending.toString(), USER_ID);
  assert.deepEqual(Object.keys(initialUpdate), ['$addToSet']);
  assert.equal(initialUpdate.$addToSet.attending.toString(), USER_ID);
  assert.equal(initialUpdate.$set, undefined);
  assert.equal(initialUpdate.$push, undefined);
  assert.equal(initialOptions.returnDocument, 'before');

  // The repair is only allowed to write over the legacy null value.
  const [repairFilter, repairUpdate, repairOptions] = calls[1];
  assert.equal(repairFilter._id.toString(), EVENT_ID);
  assert.equal(repairFilter.attending, null);
  assert.deepEqual(Object.keys(repairFilter), ['_id', 'attending']);
  assert.deepEqual(Object.keys(repairUpdate), ['$set']);
  assert.equal(repairUpdate.$set.attending.length, 1);
  assert.equal(repairUpdate.$set.attending[0].toString(), USER_ID);
  assert.equal(repairUpdate.$addToSet, undefined);
  assert.equal(repairUpdate.$push, undefined);
  assert.equal(repairOptions.returnDocument, 'after');

  // The retry is a set-add, not a replacement, so the other attendee survives.
  const [retryFilter, retryUpdate, retryOptions] = calls[2];
  assert.equal(retryFilter._id.toString(), EVENT_ID);
  assert.equal(retryFilter.$or.length, 3);
  assert.equal(retryFilter.$or[0].attending.toString(), USER_ID);
  assert.equal(retryFilter.$or[1].$expr.$lt[1], CONTENT_LIMITS.maxAttendingPerEvent);
  assert.equal(retryFilter.$or[2].attending.$exists, false);
  assert.deepEqual(Object.keys(retryUpdate), ['$addToSet']);
  assert.equal(retryUpdate.$addToSet.attending.toString(), USER_ID);
  assert.equal(retryUpdate.$set, undefined);
  assert.equal(retryUpdate.$push, undefined);
  assert.equal(retryOptions.returnDocument, 'before');

  assert.equal(res.jsonCalls[0].attending, retryEvent.attending.length);
  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 2, attendingSelf: true }]);
  assert.deepEqual(emitted, [{
    room: `event:${EVENT_ID}`,
    event: 'event:attendance',
    payload: { id: EVENT_ID, count: 2 }
  }]);

  // The null-guarded repair could not touch the initialized array. Replaying the
  // retry's $addToSet over the other attendee leaves both entries intact.
  const arrayAfterRetry = [canonicalObjectId(OTHER_ID)];
  const retryUserId = retryUpdate.$addToSet.attending;
  if (!arrayAfterRetry.includes(retryUserId)) arrayAfterRetry.push(retryUserId);
  assert.deepEqual(arrayAfterRetry, [OTHER_ID, USER_ID]);
});

test('a legacy event with no attendance field is added atomically', async t => {
  const { app } = appWithIo();
  const calls = mockUpdate(t, [{ _id: EVENT_ID, userId: OWNER_ID, attending: undefined }]);
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].$or[2].attending.$exists, false);
  assert.equal(calls[0][1].$addToSet.attending.toString(), USER_ID);
  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 1, attendingSelf: true }]);
});

test('leave is harmless for a legacy null attendance field', async t => {
  const { app, emitted } = appWithIo();
  mockUpdate(t, [null]);
  mockFindOne(t, { _id: EVENT_ID, userId: OWNER_ID, attending: null });
  const res = createControllerResponse();

  await attendEvent(request({ action: 'leave', app }), res);

  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 0, attendingSelf: false }]);
  assert.deepEqual(emitted[0].payload, { id: EVENT_ID, count: 0 });
});

test('the tenth genuine attendee notifies the owner, but a repeat is not treated as new', async t => {
  const { app, notifications, notificationCounts } = appWithIo();
  mockUpdate(t, [{ _id: EVENT_ID, userId: OWNER_ID, attending: attendees(9) }]);
  const res = createControllerResponse();

  await attendEvent(request({ app }), res);

  assert.deepEqual(res.jsonCalls, [{ ok: true, attending: 10, attendingSelf: true }]);
  assert.equal(notifications.get(OWNER_ID).length, 1);
  assert.equal(notificationCounts.get(OWNER_ID), 1);
  assert.equal(notifications.get(OWNER_ID)[0].type, 'event');
  assert.match(notifications.get(OWNER_ID)[0].text, /10 people are attending/);
});

test('invalid or absent action is rejected before any database call', async t => {
  const { app, emitted } = appWithIo();
  const update = t.mock.method(Event, 'findOneAndUpdate', async () => { throw new Error('must not query'); });
  const findOne = t.mock.method(Event, 'findOne', async () => { throw new Error('must not query'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });

  for (const action of ['toggle', 'ATTEND', '', null, ['attend']]) {
    const res = createControllerResponse();
    await attendEvent(request({ action, app }), res);
    assert.equal(res.statusCode, 400, String(action));
    assert.deepEqual(res.sent, ['Invalid attendance action.']);
  }

  assert.equal(update.mock.callCount(), 0);
  assert.equal(findOne.mock.callCount(), 0);
  assert.deepEqual(emitted, []);
});

test('invalid event IDs are rejected before any database call', async t => {
  const { app } = appWithIo();
  const update = t.mock.method(Event, 'findOneAndUpdate', async () => { throw new Error('must not query'); });
  const findOne = t.mock.method(Event, 'findOne', async () => { throw new Error('must not query'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); });

  for (const id of ['', 'not-an-id', ' 0123456789abcdef01234569', { $ne: null }, ['0123456789abcdef01234569']]) {
    const res = createControllerResponse();
    await attendEvent(request({ id, app }), res);
    assert.deepEqual(res.redirects, ['/Events'], String(id));
  }

  assert.equal(update.mock.callCount(), 0);
  assert.equal(findOne.mock.callCount(), 0);
});
