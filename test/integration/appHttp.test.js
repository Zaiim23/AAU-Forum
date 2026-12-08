'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApp } = require('../../appFactory');
const { tPost, dbUser, Event, Poll } = require('../../models/noteModel');
const { startTestHttpServer } = require('../helpers/httpServer');

const TEST_CSRF_TOKEN = 'a'.repeat(64);

function createTestSessionMiddleware(session = {}) {
  return (req, res, next) => {
    req.session = {
      ...session,
      csrfToken: TEST_CSRF_TOKEN,
      regenerate(callback) { callback(null); },
      save(callback) { callback(null); },
      destroy(callback) { callback(null); }
    };
    next();
  };
}

function createIsolatedApp(session = {}) {
  const app = createApp({ sessionMiddleware: createTestSessionMiddleware(session) });
  // Offline mock for minimal-session hydration; no MongoDB is used.
  app.set('io', { to() { return { emit() {} }; } });
  return app;
}

function chainResult(value) {
  const result = {
    sort() { return result; },
    populate() { return result; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); }
  };
  return result;
}

async function withServer(app, callback) {
  const testServer = await startTestHttpServer(app);
  try {
    await callback(testServer.url);
  } finally {
    await testServer.close();
  }
}

const authenticatedSession = {
  user: { _id: '0123456789abcdef01234567', sessionVersion: 0 },
  // A mocked MongoDB user is used by requireLogin.
};

test('public login and registration pages return real HTML without database access', async () => {
  const app = createIsolatedApp();

  await withServer(app, async url => {
    const login = await fetch(`${url}/login`);
    assert.equal(login.status, 200);
    assert.match(login.headers.get('content-type') || '', /text\/html/);
    assert.match(await login.text(), /Welcome back/);
    assert.match(await (await fetch(`${url}/register`)).text(), /Create Account/);
  });
});

test('public pages available without authentication return HTTP 200', async () => {
  const app = createIsolatedApp();

  await withServer(app, async url => {
    for (const path of ['/createPost', '/createEvent', '/Polls/addPoll']) {
      const response = await fetch(`${url}${path}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') || '', /text\/html/);
    }
  });
});

test('protected routes reject unauthenticated HTTP requests', async () => {
  const app = createIsolatedApp();

  await withServer(app, async url => {
    const checks = [
      { path: '/MyPosts', method: 'GET' },
      { path: '/Messages', method: 'GET' },
      { path: '/settings', method: 'GET' },
      { path: '/addTP', method: 'POST' },
      { path: '/addPoll', method: 'POST' },
      { path: '/votePoll/poll-1', method: 'POST' },
      { path: '/addComment', method: 'POST' },
      { path: '/deleteComment', method: 'POST' },
      { path: '/Messages/sendMessage', method: 'POST' },
      { path: '/createEvent', method: 'POST' },
      { path: '/attendEvent/event-1', method: 'POST' },
      { path: '/deleteEvent/event-1', method: 'POST' },
      { path: '/deletePoll/poll-1', method: 'POST' },
      { path: '/delete/post-1', method: 'POST' }
    ];

    for (const { path, method } of checks) {
      const options = { method, headers: { 'content-type': 'application/x-www-form-urlencoded' } };
      if (method === 'POST') options.body = `_csrf=${TEST_CSRF_TOKEN}`;
      const response = await fetch(`${url}${path}`, options);
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.match(await response.text(), /You must be logged in\./);
    }
  });
});

test('protected page allows authenticated test session with mocked database hydration', async t => {
  const app = createIsolatedApp(authenticatedSession);
  const findById = t.mock.method(dbUser, 'findById', async () => ({
    _id: '0123456789abcdef01234567',
    username: 'Test User',
    semester: '1st semester student',
    profilePic: null,
    bio: '',
    emailVerified: true,
    sessionVersion: 0
  }));
  t.after(() => findById.mock.restore());

  await withServer(app, async url => {
    const response = await fetch(`${url}/settings`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Test User/);
  });
});

test('GET /MyPosts uses real requireLogin middleware and mocked post loading', async t => {
  const app = createIsolatedApp(authenticatedSession);
  const findById = t.mock.method(dbUser, 'findById', async () => ({ _id: '0123456789abcdef01234567', emailVerified: true, sessionVersion: 0 }));
  const find = t.mock.method(tPost, 'find', () => chainResult([]));
  t.after(() => findById.mock.restore());
  t.after(() => find.mock.restore());

  await withServer(app, async url => {
    const response = await fetch(`${url}/MyPosts`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /My Posts/);
  });

  assert.equal(find.mock.callCount(), 1);
});

test('public home route renders posts through real route with mocked Mongoose operations', async t => {
  const app = createIsolatedApp();
  const find = t.mock.method(tPost, 'find', () => chainResult([]));
  t.after(() => find.mock.restore());

  await withServer(app, async url => {
    const response = await fetch(url + '/');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /No posts yet/);
  });

  assert.equal(find.mock.callCount(), 1);
});

test('public profile route returns a mocked user profile without database access', async t => {
  const app = createIsolatedApp();
  const findById = t.mock.method(dbUser, 'findById', async id => {
    assert.equal(id, '0123456789abcdef01234567');
    return { _id: '0123456789abcdef01234567', username: 'Test User', semester: 'Student', profilePic: null, bio: 'Bio' };
  });
  const findPosts = t.mock.method(tPost, 'find', () => ({ sort: async () => [] }));
  const findEvents = t.mock.method(Event, 'find', () => ({ sort: async () => [] }));
  const findPolls = t.mock.method(Poll, 'find', () => ({ sort: async () => [] }));
  t.after(() => findById.mock.restore());
  t.after(() => findPosts.mock.restore());
  t.after(() => findEvents.mock.restore());
  t.after(() => findPolls.mock.restore());

  await withServer(app, async url => {
    const response = await fetch(`${url}/profile/0123456789abcdef01234567`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Test User/);
    assert.match(await (await fetch(`${url}/profile/0123456789abcdef01234567`)).text(), /Bio/);
  });

  assert.equal(findById.mock.callCount(), 2);
  assert.equal(findPosts.mock.callCount(), 2);
  assert.equal(findEvents.mock.callCount(), 2);
  assert.equal(findPolls.mock.callCount(), 2);
});

test('public post route redirects when mocked post is not found', async t => {
  const app = createIsolatedApp();
  const findById = t.mock.method(tPost, 'findById', () => chainResult(null));
  t.after(() => findById.mock.restore());

  await withServer(app, async url => {
    const response = await fetch(`${url}/post/0123456789abcdef01234568`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/');
  });

  assert.equal(findById.mock.callCount(), 1);
});

test('authenticated invalid comment type returns HTTP 400 through real routing', async t => {
  const app = createIsolatedApp(authenticatedSession);
  const findUser = t.mock.method(dbUser, 'findById', async () => ({ _id: '0123456789abcdef01234567', emailVerified: true, sessionVersion: 0 }));
  const findById = t.mock.method(tPost, 'findById', async () => {
    throw new Error('should not query');
  });
  t.after(() => findUser.mock.restore());
  t.after(() => findById.mock.restore());

  await withServer(app, async url => {
    const response = await fetch(`${url}/deleteComment`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: TEST_CSRF_TOKEN, itemType: 'invalid', itemId: 'item-1', commentId: 'comment-1' })
    });
    assert.equal(response.status, 400);
    assert.equal(await response.text(), 'Invalid item type');
  });

  assert.equal(findById.mock.callCount(), 0);
});
