'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { addComment } = require('../../controllers/noteController');
const { tPost } = require('../../models/noteModel');
const { CONTENT_LIMITS } = require('../../services/contentLimits');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const USER_ID = '0123456789abcdef01234567';
const OWNER_ID = '0123456789abcdef01234568';
const ITEM_ID = '0123456789abcdef01234569';
const REDIRECT = `/post/${ITEM_ID}`;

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
  itemType = 'post',
  itemId = ITEM_ID,
  text = 'hello',
  redirectTo = REDIRECT,
  user = { _id: USER_ID, username: 'Test' },
  json = false,
  app
} = {}) {
  return createRequest({
    session: {},
    user,
    headers: json ? { accept: 'application/json' } : {},
    body: { itemType, itemId, text, redirectTo },
    app
  });
}

function commentEmissions(emitted) {
  return emitted.filter(item => item.event === 'comment:new');
}

function populatedFor(comment) {
  return {
    _id: ITEM_ID,
    userId: OWNER_ID,
    comments: [{
      ...comment,
      user: { _id: USER_ID, username: 'Test', semester: 'Student', bio: 'Public bio' }
    }],
    async populate() { return this; }
  };
}

function assertCapacityFilter(filter) {
  assert.equal(filter._id, ITEM_ID);
  assert.equal(filter.$or.length, 2);
  assert.deepEqual(filter.$or[0].comments, { $type: 'array' });
  const sizeExpression = filter.$or[0].$expr.$lt[0];
  assert.deepEqual(sizeExpression.$cond[0], { $isArray: '$comments' });
  assert.deepEqual(sizeExpression.$cond[1], { $size: '$comments' });
  assert.equal(sizeExpression.$cond[2], 0);
  assert.equal(filter.$or[0].$expr.$lt[1], CONTENT_LIMITS.maxCommentsPerItem);
  assert.deepEqual(filter.$or[1], { comments: { $exists: false } });
}

test('normal comment creation uses one capacity-guarded atomic $push and emits only after the write', async t => {
  const { app, emitted, notifications } = appWithIo();
  let pushed;
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    assertCapacityFilter(filter);
    pushed = document.$push.comments;
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const findById = t.mock.method(tPost, 'findById', id => {
    assert.equal(id, ITEM_ID);
    return populatedFor(pushed);
  });
  const save = t.mock.method(tPost.prototype, 'save', async () => { throw new Error('must not save a loaded post'); });
  t.after(() => { update.mock.restore(); findById.mock.restore(); save.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(findById.mock.callCount(), 1);
  assert.equal(save.mock.callCount(), 0);
  const [filter, document, options] = update.mock.calls[0].arguments;
  assertCapacityFilter(filter);
  assert.deepEqual(Object.keys(document), ['$push']);
  assert.equal(document.$push.comments.user, USER_ID);
  assert.equal(document.$push.comments.text, 'hello');
  assert.match(document.$push.comments._id.toString(), /^[a-f0-9]{24}$/);
  assert.equal(document.$push.comments.createdAt, document.$push.comments.updatedAt);
  assert.equal(options.returnDocument, 'after');
  assert.deepEqual(options.projection, { userId: 1 });
  assert.equal(options.runValidators, true);

  assert.deepEqual(res.redirects, [REDIRECT]);
  assert.deepEqual(res.jsonCalls, []);
  const commentEvents = commentEmissions(emitted);
  assert.equal(commentEvents.length, 1);
  assert.equal(commentEvents[0].room, `post:${ITEM_ID}`);
  assert.equal(commentEvents[0].event, 'comment:new');
  assert.equal(commentEvents[0].payload.itemId, ITEM_ID);
  assert.equal(commentEvents[0].payload.comment._id, document.$push.comments._id.toString());
  assert.equal(commentEvents[0].payload.comment.text, 'hello');
  assert.equal(commentEvents[0].payload.comment.user._id, USER_ID);
  assert.equal(notifications.get(OWNER_ID).length, 1);
  assert.equal(notifications.get(OWNER_ID)[0].link, REDIRECT);
});

test('a populated read without the inserted comment fails generically without emitting or notifying', async t => {
  const { app, emitted, notifications, notificationCounts } = appWithIo();
  let pushed;
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    assertCapacityFilter(filter);
    pushed = document.$push.comments;
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const unrelated = {
    _id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    user: { _id: USER_ID, username: 'Other' },
    text: 'not the inserted comment'
  };
  const findById = t.mock.method(tPost, 'findById', () => ({
    _id: ITEM_ID,
    userId: OWNER_ID,
    comments: [unrelated],
    async populate() { return this; }
  }));
  const remove = t.mock.method(tPost, 'findOneAndDelete', async () => { throw new Error('must not delete the persisted comment'); });
  t.after(() => { update.mock.restore(); findById.mock.restore(); remove.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app, json: true }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(findById.mock.callCount(), 1);
  assert.notEqual(unrelated._id, pushed._id.toString());
  assert.deepEqual(res.jsonCalls, [{ ok: false }]);
  assert.equal('comment' in res.jsonCalls[0], false);
  assert.deepEqual(res.redirects, []);
  assert.deepEqual(emitted, []);
  assert.equal(notifications.size, 0);
  assert.equal(notificationCounts.size, 0);
  assert.equal(remove.mock.callCount(), 0);
});

test('the final available comment slot is accepted when 499 comments already exist', async t => {
  const { app, emitted } = appWithIo();
  const stored = Array.from({ length: CONTENT_LIMITS.maxCommentsPerItem - 1 }, () => ({}));
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    assertCapacityFilter(filter);
    if (stored.length >= CONTENT_LIMITS.maxCommentsPerItem) return null;
    stored.push(document.$push.comments);
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const findById = t.mock.method(tPost, 'findById', () => populatedFor(stored[stored.length - 1]));
  t.after(() => { update.mock.restore(); findById.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app }), res);

  assert.equal(stored.length, CONTENT_LIMITS.maxCommentsPerItem);
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(res.redirects, [REDIRECT]);
  assert.equal(commentEmissions(emitted).length, 1);
});

test('a comment at the limit is rejected without a populated read, notification or socket emission', async t => {
  const { app, emitted, notifications, notificationCounts } = appWithIo();
  const update = t.mock.method(tPost, 'findOneAndUpdate', async () => null);
  const findOne = t.mock.method(tPost, 'findOne', async () => ({
    _id: ITEM_ID,
    comments: Array.from({ length: CONTENT_LIMITS.maxCommentsPerItem }, () => ({}))
  }));
  const findById = t.mock.method(tPost, 'findById', async () => { throw new Error('must not populate a rejected comment'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(findOne.mock.callCount(), 1);
  assert.equal(findById.mock.callCount(), 0);
  assert.deepEqual(res.redirects, [REDIRECT]);
  assert.deepEqual(emitted, []);
  assert.equal(notifications.size, 0);
  assert.equal(notificationCounts.size, 0);
});

test('concurrent attempts for the final slot allow exactly one comment', async t => {
  const { app, emitted, notifications } = appWithIo();
  const stored = Array.from({ length: CONTENT_LIMITS.maxCommentsPerItem - 1 }, () => ({}));
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    assertCapacityFilter(filter);
    if (stored.length >= CONTENT_LIMITS.maxCommentsPerItem) return null;
    stored.push(document.$push.comments);
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const findOne = t.mock.method(tPost, 'findOne', async () => ({ _id: ITEM_ID, comments: stored }));
  const findById = t.mock.method(tPost, 'findById', () => populatedFor(stored[stored.length - 1]));
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });
  const first = createControllerResponse();
  const second = createControllerResponse();

  await Promise.all([
    addComment(request({ app, json: true }), first),
    addComment(request({ app, json: true }), second)
  ]);

  assert.equal(stored.length, CONTENT_LIMITS.maxCommentsPerItem);
  assert.equal(update.mock.callCount(), 2);
  assert.equal(findOne.mock.callCount(), 1);
  assert.equal(findById.mock.callCount(), 1);
  const successful = [first, second].filter(res => res.jsonCalls.length === 1);
  assert.equal(successful.length, 1);
  assert.equal(successful[0].jsonCalls[0].ok, true);
  assert.equal(successful[0].jsonCalls[0].comment.text, 'hello');
  assert.equal([first, second].filter(res => res.redirects.length === 1).length, 1);
  assert.equal(commentEmissions(emitted).length, 1);
  assert.equal(notifications.get(OWNER_ID).length, 1);
});

test('a failed atomic push retries when a concurrent removal has left a slot available', async t => {
  const { app, emitted } = appWithIo();
  let calls = 0;
  let pushed;
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    calls += 1;
    assertCapacityFilter(filter);
    if (calls === 1) return null;
    pushed = document.$push.comments;
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const findOne = t.mock.method(tPost, 'findOne', async () => ({
    _id: ITEM_ID,
    comments: Array.from({ length: CONTENT_LIMITS.maxCommentsPerItem - 1 }, () => ({}))
  }));
  const findById = t.mock.method(tPost, 'findById', () => populatedFor(pushed));
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app }), res);

  assert.equal(update.mock.callCount(), 2);
  assert.equal(findOne.mock.callCount(), 1);
  assert.equal(findById.mock.callCount(), 1);
  assert.deepEqual(res.redirects, [REDIRECT]);
  assert.equal(commentEmissions(emitted).length, 1);
});

test('a missing legacy comments field is created by the atomic $push without a repair read', async t => {
  const { app, emitted } = appWithIo();
  let pushed;
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    assertCapacityFilter(filter);
    pushed = document.$push.comments;
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const findOne = t.mock.method(tPost, 'findOne', async () => { throw new Error('missing field must match the atomic push'); });
  const findById = t.mock.method(tPost, 'findById', () => populatedFor(pushed));
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app }), res);

  assert.equal(update.mock.callCount(), 1);
  assert.equal(findOne.mock.callCount(), 0);
  assert.deepEqual(update.mock.calls[0].arguments[0].$or[1], { comments: { $exists: false } });
  assert.deepEqual(res.redirects, [REDIRECT]);
  assert.equal(commentEmissions(emitted).length, 1);
});

test('a legacy null comments field is initialised by one guarded atomic $set', async t => {
  const { app, emitted, notifications } = appWithIo();
  let calls = 0;
  let repairedComment;
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    calls += 1;
    if (calls === 1) {
      assertCapacityFilter(filter);
      return null;
    }
    assert.deepEqual(filter, { _id: ITEM_ID, comments: null });
    assert.deepEqual(Object.keys(document), ['$set']);
    assert.equal(document.$set.comments.length, 1);
    repairedComment = document.$set.comments[0];
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const findOne = t.mock.method(tPost, 'findOne', async () => ({ _id: ITEM_ID, comments: null }));
  const findById = t.mock.method(tPost, 'findById', () => populatedFor(repairedComment));
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app }), res);

  assert.equal(update.mock.callCount(), 2);
  assert.equal(findOne.mock.callCount(), 1);
  assert.equal(repairedComment.user, USER_ID);
  assert.equal(repairedComment.text, 'hello');
  assert.deepEqual(res.redirects, [REDIRECT]);
  assert.equal(commentEmissions(emitted).length, 1);
  assert.equal(notifications.get(OWNER_ID).length, 1);
});

test('a losing legacy-null repair retries the conditional $push instead of overwriting a concurrent array', async t => {
  const { app, emitted } = appWithIo();
  let calls = 0;
  let pushed;
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    calls += 1;
    if (calls === 1) {
      assertCapacityFilter(filter);
      return null;
    }
    if (calls === 2) {
      assert.deepEqual(filter, { _id: ITEM_ID, comments: null });
      assert.deepEqual(Object.keys(document), ['$set']);
      return null; // Another request repaired/replaced the legacy value first.
    }
    assertCapacityFilter(filter);
    pushed = document.$push.comments;
    return { _id: ITEM_ID, userId: OWNER_ID };
  });
  const findOne = t.mock.method(tPost, 'findOne', async () => ({ _id: ITEM_ID, comments: null }));
  const findById = t.mock.method(tPost, 'findById', () => populatedFor(pushed));
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });
  const res = createControllerResponse();

  await addComment(request({ app }), res);

  assert.equal(update.mock.callCount(), 3);
  assert.equal(findOne.mock.callCount(), 1);
  assert.deepEqual(res.redirects, [REDIRECT]);
  assert.equal(commentEmissions(emitted).length, 1);
});

test('invalid comments and unauthenticated requests never query MongoDB or emit', async t => {
  const { app, emitted } = appWithIo();
  const update = t.mock.method(tPost, 'findOneAndUpdate', async () => { throw new Error('must not update'); });
  const findOne = t.mock.method(tPost, 'findOne', async () => { throw new Error('must not read'); });
  const findById = t.mock.method(tPost, 'findById', async () => { throw new Error('must not populate'); });
  t.after(() => { update.mock.restore(); findOne.mock.restore(); findById.mock.restore(); });

  const invalidRequests = [
    { text: '' },
    { text: '   ' },
    { text: 'a'.repeat(CONTENT_LIMITS.commentText + 1) },
    { text: null },
    { text: [] },
    { text: 1 },
    { itemId: '' },
    { itemId: 'not-an-id' },
    { itemId: { $ne: null } },
    { itemId: [ITEM_ID] },
    { itemType: 'invalid' }
  ];

  for (const overrides of invalidRequests) {
    const res = createControllerResponse();
    await addComment(request({ ...overrides, app }), res);
    assert.equal(res.redirects.length, 1, JSON.stringify(overrides));
  }

  const unauthenticated = createControllerResponse();
  await addComment(request({ user: null, app }), unauthenticated);

  assert.deepEqual(unauthenticated.redirects, [REDIRECT]);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(findOne.mock.callCount(), 0);
  assert.equal(findById.mock.callCount(), 0);
  assert.deepEqual(emitted, []);
});
