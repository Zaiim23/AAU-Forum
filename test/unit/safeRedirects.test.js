'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { addComment, deleteComment, sendResult } = require('../../controllers/noteController');
const { tPost } = require('../../models/noteModel');
const { createApp, createRequest } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

const UNSAFE_REDIRECTS = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'javascript&#58;alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'https://evil.example',
  'http://evil.example',
  '//evil.example',
  '//evil.example/path',
  'https:evil.example',
  'relative-path',
  '../evil',
  '\\evil',
  '/\\evil',
  '/%5Cevil',
  '/%5cevil',
  '/foo\\bar',
  '/foo\nbar',
  '/foo\rbar',
  '/foo\tbar',
  '/foo bar',
  ' /foo',
  '/foo ',
  '/foo\u00a0bar',
  '#foo',
  '#javascript:alert(1)',
  null,
  undefined,
  123,
  { toString() { return 'javascript:alert(1)'; } }
];

const VALID_REDIRECTS = ['/', '#', '/post/1', '/Events/1', '/Messages/1', '/Polls?x=1#results'];

function createFakeCommentApp() {
  const app = createApp({ notificationCounts: new Map(), notifications: new Map() });
  app.set('io', { to() { return { emit() {} }; } });
  return app;
}

test('sendResult permits safe local redirects and always blocks unsafe external or script URLs', () => {
  for (const redirect of UNSAFE_REDIRECTS) {
    const req = createRequest({ headers: {} });
    const res = createControllerResponse();
    sendResult(req, res, { ok: true }, redirect);
    assert.deepEqual(res.redirects, ['/'], String(redirect));
  }

  for (const redirect of VALID_REDIRECTS) {
    const req = createRequest({ headers: {} });
    const res = createControllerResponse();
    sendResult(req, res, { ok: true }, redirect);
    assert.deepEqual(res.redirects, [redirect], String(redirect));
  }
});

test('sendResult does not redirect at all when JSON response is requested', () => {
  const req = createRequest({ headers: { accept: 'application/json' } });
  const res = createControllerResponse();
  sendResult(req, res, { ok: true }, 'javascript:alert(1)');
  assert.deepEqual(res.redirects, []);
  assert.equal(res.jsonCalls.length, 1);
});

test('addComment rejects unsafe redirectTo values and uses safe internal destinations instead', async t => {
  for (const redirectTo of UNSAFE_REDIRECTS) {
    const updates = [];
    const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
      updates.push(document);
      return { _id: '0123456789abcdef0123456a', userId: '0123456789abcdef01234568' };
    });
    const findById = t.mock.method(tPost, 'findById', () => ({
      comments: [{ ...updates[0].$push.comments, user: { _id: '0123456789abcdef01234567', username: 'Attacker' } }],
      async populate() { return this; }
    }));

    try {
      const req = createRequest({
        session: {},
        user: { _id: '0123456789abcdef01234567', username: 'Attacker' },
        headers: {},
        body: { itemType: 'post', itemId: '0123456789abcdef0123456a', text: 'hello', redirectTo },
        app: createFakeCommentApp()
      });
      const res = createControllerResponse();
      await addComment(req, res);

      assert.deepEqual(res.redirects, ['/'], String(redirectTo));
      assert.equal(updates.length, 1);
      assert.equal(updates[0].$push.comments.text, 'hello');
    } finally {
      update.mock.restore();
      findById.mock.restore();
    }
  }
});

test('addComment rejects unsafe redirectTo even when no comment can be added', async t => {
  const update = t.mock.method(tPost, 'findOneAndUpdate', async () => null);
  const findOne = t.mock.method(tPost, 'findOne', async () => null);
  try {
    const req = createRequest({
      session: {},
      user: { _id: '0123456789abcdef01234567', username: 'Attacker' },
      headers: {},
      body: { itemType: 'post', itemId: '0123456789abcdef0123456a', text: 'hello', redirectTo: 'javascript:alert(1)' },
      app: createFakeCommentApp()
    });
    const res = createControllerResponse();
    await addComment(req, res);
    assert.deepEqual(res.redirects, ['/']);
  } finally {
    update.mock.restore();
    findOne.mock.restore();
  }
});

test('addComment preserves valid existing internal redirects and generated notification links', async t => {
  const redirectTo = '/post/0123456789abcdef0123456a?x=1#comments';
  const updates = [];
  const update = t.mock.method(tPost, 'findOneAndUpdate', async (filter, document) => {
    updates.push(document);
    return { _id: '0123456789abcdef0123456a', userId: '0123456789abcdef01234568' };
  });
  const findById = t.mock.method(tPost, 'findById', () => ({
    comments: [{ ...updates[0].$push.comments, user: { _id: '0123456789abcdef01234567', username: 'Alice' } }],
    async populate() { return this; }
  }));
  try {
    const app = createFakeCommentApp();
    const req = createRequest({
      session: {},
      user: { _id: '0123456789abcdef01234567', username: 'Alice' },
      headers: {},
      body: { itemType: 'post', itemId: '0123456789abcdef0123456a', text: 'hello', redirectTo },
      app
    });
    const res = createControllerResponse();
    await addComment(req, res);

    assert.deepEqual(res.redirects, [redirectTo]);
    assert.equal(updates.length, 1);
    const recipientNotifications = app.get('notifications').get('0123456789abcdef01234568') || [];
    assert.equal(recipientNotifications.at(-1)?.link, redirectTo);
  } finally {
    update.mock.restore();
    findById.mock.restore();
  }
});

test('deleteComment rejects unsafe redirectTo values in both matching and non-matching comment paths', async t => {
  for (const comment of [
    { _id: '0123456789abcdef0123456c', user: '0123456789abcdef01234567', deleteOne() {} },
    null
  ]) {
    for (const redirectTo of UNSAFE_REDIRECTS) {
      const item = {
        comments: { id() { return comment; } },
        saved: false,
        async save() { this.saved = true; }
      };
      const findById = t.mock.method(tPost, 'findById', async () => item);
      try {
        const req = createRequest({
          session: {},
          user: { _id: '0123456789abcdef01234567' },
          headers: {},
          body: { itemType: 'post', itemId: '0123456789abcdef0123456a', commentId: '0123456789abcdef0123456c', redirectTo },
          app: createApp()
        });
        const res = createControllerResponse();
        await deleteComment(req, res);
        assert.deepEqual(res.redirects, ['/'], `${String(redirectTo)} ${comment ? 'matching' : 'nonmatching'}`);
      } finally {
        findById.mock.restore();
      }
    }
  }
});

test('deleteComment preserves valid internal redirects', async t => {
  const comment = { _id: '0123456789abcdef0123456c', user: '0123456789abcdef01234567', deleteOne() {} };
  const item = { comments: { id() { return comment; } }, async save() {} };
  const findById = t.mock.method(tPost, 'findById', async () => item);
  try {
    const req = createRequest({
      session: {},
      user: { _id: '0123456789abcdef01234567' },
      headers: {},
      body: { itemType: 'post', itemId: '0123456789abcdef0123456a', commentId: '0123456789abcdef0123456c', redirectTo: '/post/0123456789abcdef0123456a' },
      app: createApp()
    });
    const res = createControllerResponse();
    await deleteComment(req, res);
    assert.deepEqual(res.redirects, ['/post/0123456789abcdef0123456a']);
  } finally {
    findById.mock.restore();
  }
});
