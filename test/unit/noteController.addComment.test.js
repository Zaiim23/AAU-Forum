'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { addComment } = require('../../controllers/noteController');
const { Event } = require('../../models/noteModel');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

test('addComment rejects invalid item types without querying a model', async t => {
  const findById = t.mock.method(Event, 'findById', async () => {
    throw new Error('should not query');
  });
  t.after(() => findById.mock.restore());

  const app = createApp({ notificationCounts: new Map(), notifications: new Map() });
  app.set('io', { to() { return { emit() {} }; } });
  const req = createRequest({ session: {}, user: { _id: 'user-1', username: 'Test' }, headers: {}, body: { itemType: 'invalid', itemId: 'event-1', text: 'hello' }, app });
  const res = createControllerResponse();

  await addComment(req, res);

  assert.deepEqual(res.redirects, ['/']);
  assert.equal(findById.mock.callCount(), 0);
});

test('addComment adds a trimmed event comment and emits on the event room', async t => {
  const userId = 'user-1';
  const eventId = 'event-1';
  const initial = { _id: eventId, userId, comments: [], saved: false, async save() { this.saved = true; } };
  const addedComment = { _id: 'comment-1', user: userId, text: 'hello', createdAt: new Date(0), updatedAt: new Date(0) };
  const populated = { _id: eventId, comments: [addedComment], populateCalls: [], async populate(name) { this.populateCalls.push(name); return this; } };
  let findCalls = 0;
  const findById = t.mock.method(Event, 'findById', id => {
    assert.equal(id, eventId);
    findCalls += 1;
    return findCalls === 1 ? initial : populated;
  });
  t.after(() => findById.mock.restore());

  const emitted = [];
  const io = { to(room) { return { emit(event, payload) { emitted.push({ room, event, payload }); } }; } };
  const app = createApp({ notificationCounts: new Map(), notifications: new Map() });
  app.set('io', io);
  const req = createRequest({
    session: {},
    user: { _id: userId, username: 'Test' },
    headers: {},
    body: { itemType: 'event', itemId: eventId, text: '  hello  ', redirectTo: `/Events/${eventId}` },
    app
  });
  const res = createControllerResponse();

  await addComment(req, res);

  assert.equal(initial.saved, true);
  assert.deepEqual(initial.comments, [{ user: userId, text: 'hello' }]);
  assert.deepEqual(populated.populateCalls, ['comments.user']);
  assert.equal(findById.mock.callCount(), 2);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, `event:${eventId}`);
  assert.equal(emitted[0].event, 'comment:new');
  assert.equal(emitted[0].payload.itemId, eventId);
  assert.equal(emitted[0].payload.comment, addedComment);
  assert.deepEqual(res.redirects, [`/Events/${eventId}`]);
});
