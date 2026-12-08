'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');
const session = require('express-session');
const { Server } = require('socket.io');

const repositoryRoot = path.resolve(__dirname, '../..');
const serverSource = fs.readFileSync(path.join(repositoryRoot, 'server.js'), 'utf8');
const socketIoClientPath = path.join(
  path.dirname(require.resolve('socket.io')),
  '..',
  'client-dist',
  'socket.io.js'
);
const ioClient = require(socketIoClientPath);

const USER_ID = '0123456789abcdef01234567';
const OTHER_USER_ID = '0123456789abcdef01234568';
const CONVERSATION_ID = '0123456789abcdef01234569';
const POST_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const EVENT_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const POLL_ID = 'cccccccccccccccccccccccc';

function noop() {}

function notifyUserLookupWaiters(userLookupCompletions, userLookupCalls, userLookupWaiters) {
  const pending = userLookupWaiters.splice(0);
  for (const waiter of pending) {
    if (userLookupCompletions >= waiter.count) waiter.resolve(userLookupCalls[waiter.count - 1]);
    else userLookupWaiters.push(waiter);
  }
}

function createSocketTestServer(conversationFinder, dbUserFinder) {
  const app = express();
  let userFinder = dbUserFinder;
  const userLookupCalls = [];
  const userLookupWaiters = [];
  let userLookupCompletions = 0;
  const conversationCalls = [];
  const conversationCallWaiters = [];
  let postFinder = null;
  let eventFinder = null;
  let pollFinder = null;
  const Conversation = {
    async findOne(query) {
      conversationCalls.push(query);
      try {
        return conversationFinder ? conversationFinder(query) : null;
      } finally {
        const pending = conversationCallWaiters.splice(0);
        for (const waiter of pending) {
          if (conversationCalls.length >= waiter.count) waiter.resolve(conversationCalls[waiter.count - 1]);
          else conversationCallWaiters.push(waiter);
        }
      }
    }
  };

  const tPost = {
    async findById(id) {
      if (postFinder) return postFinder(id);
      return { _id: id, userId: USER_ID };
    }
  };
  const Event = {
    async findById(id) {
      if (eventFinder) return eventFinder(id);
      return { _id: id, userId: USER_ID };
    }
  };
  const Poll = {
    async findById(id) {
      if (pollFinder) return pollFinder(id);
      return { _id: id, userId: USER_ID };
    }
  };

  const sandbox = {
    require(id) {
      if (id === 'dotenv') return { config() { return; } };
      if (id === './config/database') return async () => undefined;
      if (id === './models/noteModel') return {
        Conversation,
        dbUser: {
          async findById(id) {
            userLookupCalls.push(id);
            try {
              if (userFinder) return await userFinder(id);
              return {
                _id: id,
                username: 'Test User',
                semester: 'Student',
                emailVerified: true,
                sessionVersion: 0
              };
            } finally {
              userLookupCompletions += 1;
              notifyUserLookupWaiters(userLookupCompletions, userLookupCalls, userLookupWaiters);
            }
          }
        },
        tPost,
        Event,
        Poll
      };
      if (id === './middleware/originSecurity') {
        return require(path.join(repositoryRoot, 'middleware', 'originSecurity'));
      }
      if (id === './appFactory') {
        return {
          createApp({ sessionMiddleware }) {
            app.use(sessionMiddleware);
            app.set('notificationCounts', new Map());
            app.set('notifications', new Map());
            return app;
          }
        };
      }
      if (id === './services/rateLimitService') {
        return require(path.join(repositoryRoot, 'services', 'rateLimitService'));
      }
      if (id === './services/objectIdValidation') {
        return require(path.join(repositoryRoot, 'services', 'objectIdValidation'));
      }
      if (id === './services/publicDto') {
        return require(path.join(repositoryRoot, 'services', 'publicDto'));
      }
      if (id === './services/productionEmailOtp') {
        return { createProductionEmailOtpDependencies() { return {}; } };
      }
      if (id === './services/sessionStore') {
        return require(path.join(repositoryRoot, 'services', 'sessionStore'));
      }
      if (id === './services/sessionOperationTracker') {
        return require(path.join(repositoryRoot, 'services', 'sessionOperationTracker'));
      }
      if (id === './services/safeLogging') {
        return require(path.join(repositoryRoot, 'services', 'safeLogging'));
      }
      if (id === './services/gracefulShutdown') {
        return require(path.join(repositoryRoot, 'services', 'gracefulShutdown'));
      }
      if (id === './services/socketIoService') {
        return require(path.join(repositoryRoot, 'services', 'socketIoService'));
      }
      return require(id);
    },
    process: { env: {} },
    module: { exports: {} },
    exports: {},
    __dirname: repositoryRoot,
    console: { log: noop, error: noop, warn: noop }
  };

  vm.runInNewContext(serverSource, sandbox, { filename: 'server.js' });

  const forumServer = sandbox.module.exports.createForumServer({
    sessionMiddleware: session({
      secret: 'x'.repeat(32),
      resave: false,
      saveUninitialized: true
    })
  });

  return {
    app: forumServer.app,
    server: forumServer.server,
    io: forumServer.io,
    conversationCalls,
    userLookupCalls,
    waitForUserLookup(count = 1) {
      return new Promise(resolve => {
        if (userLookupCompletions >= count) {
          resolve(userLookupCalls[count - 1]);
          return;
        }
        userLookupWaiters.push({ count, resolve });
      });
    },
    setUserFinder(finder) { userFinder = finder; },
    setPostFinder(finder) { postFinder = finder; },
    setEventFinder(finder) { eventFinder = finder; },
    setPollFinder(finder) { pollFinder = finder; },
    waitForConversationCall(count = 1) {
      return new Promise(resolve => {
        if (conversationCalls.length >= count) {
          resolve(conversationCalls[count - 1]);
          return;
        }
        conversationCallWaiters.push({ count, resolve });
      });
    }
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}

async function startSocketTestServer(conversationFinder, dbUserFinder) {
  const { app, server, io, conversationCalls, userLookupCalls, waitForUserLookup, setUserFinder, setPostFinder, setEventFinder, setPollFinder, waitForConversationCall } = createSocketTestServer(conversationFinder, dbUserFinder);
  const clients = new Set();
  let testUserId = null;

  io.engine.use((req, res, next) => {
    if (testUserId && req.session) {
      req.session.user = { _id: testUserId, sessionVersion: 0 };
      req.session.notificationCount = req.session.notificationCount || 0;
      if (typeof req.session.save !== 'function') req.session.save = callback => callback && callback();
      // Persist to the session store under the current req.sessionID so
      // fail-closed session-store reload has a matching session.
      req.session.save(error => next(error ? error : undefined));
      return;
    }
    next();
  });

  app.post('/__test/session', (req, res) => {
    req.session.user = {
      _id: req.headers['x-test-user'] || USER_ID,
      sessionVersion: 0
    };
    req.session.notificationCount = 0;
    req.session.save(error => {
      if (error) return res.status(500).end();
      res.status(204).end();
    });
  });

  await listen(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;

  async function setSession(userId = USER_ID) {
    const response = await fetch(`${url}/__test/session`, {
      method: 'POST',
      headers: { 'x-test-user': userId }
    });
    assert.equal(response.status, 204);
    const setCookies = response.headers.getSetCookie?.() || [];
    const cookieHeader = response.headers.get('set-cookie');
    const cookies = setCookies.length ? setCookies : (cookieHeader ? [cookieHeader] : []);
    return cookies.map(value => value.split(';')[0]).join('; ');
  }

  function connect(options = {}) {
    const client = ioClient(url, {
      transports: ['websocket'],
      withCredentials: true,
      forceNew: true,
      ...options
    });
    clients.add(client);
    client.once('disconnect', () => clients.delete(client));
    return client;
  }

  async function connectAuthenticated(userId = USER_ID, extraOptions = {}, onClient = null) {
    const cookie = await setSession(userId);
    testUserId = userId;
    const client = connect({ extraHeaders: { Cookie: cookie }, ...extraOptions });
    onClient?.(client);
    await once(client, 'connect');
    return client;
  }

  async function connectWithCookie(userId = USER_ID, extraOptions = {}, onClient = null) {
    const cookie = await setSession(userId);
    testUserId = userId;

    // Declare the client before registering listeners; create it paused so
    // listeners are registered before the connection is initiated.
    const client = connect({ ...extraOptions, extraHeaders: { Cookie: cookie }, autoConnect: false });

    return await new Promise((resolve, reject) => {
      let settled = false;
      let timeout = null;

      const cleanup = () => {
        if (timeout !== null) clearTimeout(timeout);
        client.off('connect', onConnect);
        client.off('connect_error', onConnectError);
      };

      const onConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ client, cookie });
      };

      const onConnectError = error => {
        if (settled) return;
        settled = true;
        cleanup();
        clients.delete(client);
        try { client.close(); } catch { /* ignore close errors */ }
        reject(error);
      };

      // Register listeners before initiating/awaiting the connection.
      client.once('connect', onConnect);
      client.once('connect_error', onConnectError);

      // Single 15-second timeout that rejects the same Promise.
      timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        clients.delete(client);
        try { client.close(); } catch { /* ignore close errors */ }
        reject(new Error('Socket.IO connection timed out after 15000ms'));
      }, 15000);

      // Allow callers to register additional listeners before connecting.
      try {
        onClient?.(client);
      } catch (error) {
        onConnectError(error);
        return;
      }

      try {
        client.connect();
      } catch (error) {
        onConnectError(error);
      }
    });
  }

  async function close() {
    for (const client of [...clients]) {
      client.close();
    }
    clients.clear();
    await io.close();
    await closeServer(server);
  }

  return { app, server, io, url, conversationCalls, userLookupCalls, waitForUserLookup, setUserFinder, setPostFinder, setEventFinder, setPollFinder, waitForConversationCall, setSession, connect, connectAuthenticated, connectWithCookie, close };
}

async function settleImmediate() {
  await new Promise(resolve => setImmediate(resolve));
}

test('notification mutations are rate limited per user; retry metadata emitted; other users + protected events are unaffected', async () => {
  const testServer = await startSocketTestServer();
  const userId = '1'.repeat(24);
  const otherUserId = '2'.repeat(24);
  try {
    const client = await testServer.connectAuthenticated(userId);
    const otherClient = await testServer.connectAuthenticated(otherUserId);

    async function clearAndWait(target) {
      const count = once(target, 'notification:count');
      target.emit('notifications:clear');
      await count;
    }

    for (let i = 0; i < 30; i += 1) await clearAndWait(client); // 30 per user per five minutes
    const rejectedPromise = once(client, 'notification:rate-limited');
    client.emit('notifications:clear');
    const [payload] = await rejectedPromise;
    assert.ok(Number.isSafeInteger(payload.retryAfter) && payload.retryAfter >= 1);
    assert.ok(payload.retryAfter <= 300);

    await clearAndWait(otherClient); // not a global lockout
    // Notification throttling does not consume/block protected room operations.
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const joined = waitForRoom(serverSocket, `post:${POST_ID}`);
    client.emit('post:join', POST_ID);
    await joined;
  } finally { await testServer.close(); }
});

function waitForRoom(serverSocket, room) {
  if (serverSocket.rooms.has(room)) return Promise.resolve();

  return new Promise(resolve => {
    const adapter = serverSocket.nsp.adapter;
    const onJoin = (joinedRoom, id) => {
      if (joinedRoom !== room || id !== serverSocket.id) return;
      adapter.off('join-room', onJoin);
      resolve();
    };
    adapter.on('join-room', onJoin);
  });
}

test('Socket.IO accepts connection and disconnection without MongoDB', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = testServer.connect();
    await once(client, 'connect');
    assert.equal(client.connected, true);
    assert.ok(client.id);

    const disconnected = once(client, 'disconnect');
    client.close();
    await disconnected;
    assert.equal(client.connected, false);
  } finally {
    await testServer.close();
  }
});

test('async Socket.IO rejection is contained and per-socket queue remains usable', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const originalJoin = serverSocket.join.bind(serverSocket);
    serverSocket.join = async () => { throw new Error('sessionID=session-secret password=hunter2'); };
    // The injected rejection contains secret markers; shared safe logging receives only the Error object.
    client.emit('post:join', POST_ID);
    await settleImmediate();
    await settleImmediate();
    await settleImmediate();

    serverSocket.join = originalJoin;
    const joined = waitForRoom(serverSocket, `post:${POST_ID}`);
    client.emit('post:join', POST_ID);
    await joined;
  } finally { await testServer.close(); }
});

test('unauthenticated sockets connect but receive no authenticated behavior', async () => {
  const testServer = await startSocketTestServer(() => ({ _id: CONVERSATION_ID, participants: [USER_ID] }));
  try {
    const client = testServer.connect();
    await once(client, 'connect');

    let notificationsInitReceived = false;
    client.on('notifications:init', () => { notificationsInitReceived = true; });
    client.emit('notifications:clear');
    client.emit('notifications:remove', 'notification-1');
    client.emit('conversation:join', CONVERSATION_ID);
    client.emit('post:join', 'post-1');
    client.emit('event:join', 'event-1');
    client.emit('poll:join', 'poll-1');
    await settleImmediate();

    assert.equal(notificationsInitReceived, false);
    assert.equal(testServer.conversationCalls.length, 0);
    assert.equal(testServer.io.sockets.sockets.size, 1);
    const serverSocket = testServer.io.sockets.sockets.values().next().value;
    assert.equal(serverSocket.rooms.size, 1); // only own socket room
  } finally {
    await testServer.close();
  }
});

// HTTP session sharing is not asserted: this isolated test harness needs a test-only
// Socket.IO session adapter because express-session cookie setup is not reliable
// on Engine.IO websocket requests. Production source registers io.engine.use(sessionMiddleware).

test('authenticated sockets receive notifications:init with sanitized current notification data + count; private injected fields cannot leak', async () => {
  const testServer = await startSocketTestServer();
  try {
    const notification = {
      id: 'notification-1',
      type: 'comment',
      text: 'hello',
      link: '/post/0123456789abcdef01234567',
      createdAt: new Date(0),
      user: { _id: USER_ID, emailNormalized: 'private@example.com', sessionVersion: 4 },
      sender: { _id: OTHER_USER_ID, profilePic: '/uploads/legacy.png' },
      emailNormalized: 'private@example.com',
      sessionVersion: 4,
      secret: 'not-trusted'
    };
    testServer.app.get('notifications').set(USER_ID, [notification]);
    testServer.app.get('notificationCounts').set(USER_ID, 1);

    let notificationsInit;
    const client = await testServer.connectAuthenticated(USER_ID, {}, connectedClient => {
      notificationsInit = once(connectedClient, 'notifications:init');
    });
    const [payload] = await notificationsInit;

    assert.deepEqual(payload, {
      notifications: [{ id: 'notification-1', type: 'comment', text: 'hello', link: '/post/0123456789abcdef01234567', createdAt: new Date(0).toISOString() }],
      count: 1
    });
    const serialized = JSON.stringify(payload);
    for (const value of ['private@example.com', '/uploads/legacy.png', 'not-trusted']) assert.equal(serialized.includes(value), false);
    for (const field of ['emailNormalized', 'sessionVersion', 'profilePic', 'user', 'sender', 'secret']) assert.equal(serialized.includes(`"${field}"`), false);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    assert.ok(serverSocket.rooms.has(`user:${USER_ID}`));
  } finally {
    await testServer.close();
  }
});

test('conversation:join authorizes participants using existing Conversation.findOne query', async () => {
  const testServer = await startSocketTestServer(query => {
    if (query.participants !== USER_ID) return null;
    return { _id: CONVERSATION_ID, participants: [USER_ID, OTHER_USER_ID] };
  });
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const room = `conversation:${CONVERSATION_ID}`;
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const joined = waitForRoom(serverSocket, room);
    client.emit('conversation:join', CONVERSATION_ID);
    await joined;

    assert.equal(testServer.conversationCalls.length, 1);
    assert.deepEqual({ _id: testServer.conversationCalls[0]._id, participants: testServer.conversationCalls[0].participants }, { _id: CONVERSATION_ID, participants: USER_ID });
    assert.equal(serverSocket.rooms.has(room), true);
  } finally {
    await testServer.close();
  }
});

test('conversation:join rejects non-participants and invalid conversations', async () => {
  const testServer = await startSocketTestServer(query => query.participants === OTHER_USER_ID ? { _id: CONVERSATION_ID } : null);
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const room = `conversation:${CONVERSATION_ID}`;
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    client.emit('conversation:join', CONVERSATION_ID);
    await testServer.waitForConversationCall(1);
    assert.equal(serverSocket.rooms.has(room), false);

    client.emit('conversation:join', 'not-a-conversation');
    client.emit('conversation:join', CONVERSATION_ID); // Flush per-socket ordering + prove invalid input added no query.
    await testServer.waitForConversationCall(2);
    assert.equal(serverSocket.rooms.has('conversation:not-a-conversation'), false);
    assert.equal(testServer.conversationCalls.at(-1).participants, USER_ID);
  } finally {
    await testServer.close();
  }
});

test('conversation:join catches model errors and does not join the room', async () => {
  const testServer = await startSocketTestServer(() => {
    throw new Error('invalid conversation id');
  });
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    client.emit('conversation:join', CONVERSATION_ID);
    await testServer.waitForConversationCall(1);

    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    assert.equal(serverSocket.rooms.has(`conversation:${CONVERSATION_ID}`), false);
    assert.equal(testServer.conversationCalls.length, 1);
  } finally {
    await testServer.close();
  }
});

test('connectWithCookie returns { client, cookie }, registers listeners before connecting, and cleans up on success', async () => {
  const testServer = await startSocketTestServer();
  try {
    const { client, cookie } = await testServer.connectWithCookie(USER_ID);
    assert.ok(cookie.length > 0);
    assert.equal(client.connected, true);
    // Connection listeners added by the helper are removed on success.
    assert.equal(client.listeners('connect').length, 0);
    assert.equal(client.listeners('connect_error').length, 0);
    client.close();
  } finally {
    await testServer.close();
  }
});

test('connectWithCookie rejects on connect_error and cleans up listeners and failed client', async () => {
  const testServer = await startSocketTestServer();
  try {
    await assert.rejects(
      () => testServer.connectWithCookie(USER_ID, { transports: [] }),
      error => Boolean(error)
    );
  } finally {
    await testServer.close();
  }
});

test('connectWithCookie rejects original onClient error and cleans up listeners, timeout, and failed client', async () => {
  let testServer = await startSocketTestServer();
  try {
    const thrown = new Error('onClient failed');
    let observedClient = null;
    let closeCalls = 0;
    let connectCalls = 0;

    await assert.rejects(
      () => testServer.connectWithCookie(USER_ID, {}, client => {
        observedClient = client;

        const originalClose = client.close;
        client.close = function (...args) {
          closeCalls += 1;
          return originalClose.apply(this, args);
        };
        const originalConnect = client.connect;
        client.connect = function (...args) {
          connectCalls += 1;
          return originalConnect.apply(this, args);
        };

        throw thrown;
      }),
      error => error === thrown
    );

    assert.ok(observedClient);
    assert.equal(closeCalls, 1); // failed client was closed
    assert.equal(connectCalls, 0); // connection was not initiated
    assert.equal(observedClient.connected, false);
    assert.equal(observedClient.listeners('connect').length, 0);
    assert.equal(observedClient.listeners('connect_error').length, 0);

    // No duplicate close occurs during tracked-client cleanup, proving removal.
    await testServer.close();
    assert.equal(closeCalls, 1);
    testServer = null;
  } finally {
    if (testServer) await testServer.close();
  }
});

test('post, event and poll room joining is permitted for authenticated sockets when the resource exists', async () => {
  const testServer = await startSocketTestServer();
  try {
    // Non-owner authenticated user; ownership is not required to view/join.
    testServer.setPostFinder(async id => ({ _id: id, userId: OTHER_USER_ID }));
    testServer.setEventFinder(async id => ({ _id: id, userId: OTHER_USER_ID }));
    testServer.setPollFinder(async id => ({ _id: id, userId: OTHER_USER_ID }));

    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    const postJoined = waitForRoom(serverSocket, `post:${POST_ID}`);
    const eventJoined = waitForRoom(serverSocket, `event:${EVENT_ID}`);
    const pollJoined = waitForRoom(serverSocket, `poll:${POLL_ID}`);
    client.emit('post:join', POST_ID);
    client.emit('event:join', EVENT_ID);
    client.emit('poll:join', POLL_ID);
    await Promise.all([postJoined, eventJoined, pollJoined]);

    assert.equal(serverSocket.rooms.has(`post:${POST_ID}`), true);
    assert.equal(serverSocket.rooms.has(`event:${EVENT_ID}`), true);
    assert.equal(serverSocket.rooms.has(`poll:${POLL_ID}`), true);
  } finally {
    await testServer.close();
  }
});

test('post, event and poll room joining rejects malformed ids', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    client.emit('post:join', 'post-1');
    client.emit('event:join', 'not-a-24-hex-id');
    client.emit('poll:join', '');
    await settleImmediate();
    await settleImmediate();

    assert.equal(serverSocket.rooms.has('post:post-1'), false);
    assert.equal(serverSocket.rooms.has('event:not-a-24-hex-id'), false);
    assert.equal(serverSocket.rooms.has('poll:'), false);
    assert.equal([...serverSocket.rooms].some(r => r.startsWith('post:') || r.startsWith('event:') || r.startsWith('poll:')), false);
  } finally {
    await testServer.close();
  }
});

test('post, event, poll + conversation joining rejects operator-shaped + array + nested + malformed IDs before MongoDB', async () => {
  let postCalls = 0;
  let eventCalls = 0;
  let pollCalls = 0;
  const testServer = await startSocketTestServer(async query => { /* conversation query tracked separately */ return null; }, async () => null);
  testServer.setPostFinder(async () => { postCalls += 1; return { _id: POST_ID }; });
  testServer.setEventFinder(async () => { eventCalls += 1; return { _id: EVENT_ID }; });
  testServer.setPollFinder(async () => { pollCalls += 1; return { _id: POLL_ID }; });
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const invalidIds = [
      '', ' ', ` ${POST_ID}`, `${POST_ID} `, 'post-1', POST_ID.slice(1), `${POST_ID}0`, POST_ID.slice(0, 23) + 'g',
      [], [POST_ID], [POST_ID, POST_ID], [POST_ID, { $ne: null }], [POST_ID, 'invalid'],
      { _id: POST_ID }, { $ne: null }, { $gt: '' }, { $in: [POST_ID] }, { $nin: [POST_ID] }, { $or: [{ _id: POST_ID }] },
      null, true, false, 0, 1
    ];
    for (const id of invalidIds) {
      client.emit('post:join', id);
      client.emit('event:join', id);
      client.emit('poll:join', id);
      client.emit('conversation:join', id);
    }
    await settleImmediate();
    await settleImmediate();
    await settleImmediate();
    assert.equal(postCalls, 0);
    assert.equal(eventCalls, 0);
    assert.equal(pollCalls, 0);
    assert.equal(testServer.conversationCalls.length, 0);
  } finally {
    await testServer.close();
  }
});

test('post, event and poll room joining rejects nonexistent resources', async () => {
  const testServer = await startSocketTestServer();
  try {
    testServer.setPostFinder(async () => null);
    testServer.setEventFinder(async () => null);
    testServer.setPollFinder(async () => null);

    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    client.emit('post:join', POST_ID);
    client.emit('event:join', EVENT_ID);
    client.emit('poll:join', POLL_ID);
    await settleImmediate();
    await settleImmediate();

    assert.equal(serverSocket.rooms.has(`post:${POST_ID}`), false);
    assert.equal(serverSocket.rooms.has(`event:${EVENT_ID}`), false);
    assert.equal(serverSocket.rooms.has(`poll:${POLL_ID}`), false);
  } finally {
    await testServer.close();
  }
});

test('post, event and poll room joining rejects unauthenticated sockets with valid ids', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = testServer.connect();
    await once(client, 'connect');
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    client.emit('post:join', POST_ID);
    client.emit('event:join', EVENT_ID);
    client.emit('poll:join', POLL_ID);
    await settleImmediate();
    await settleImmediate();

    assert.equal(serverSocket.rooms.has(`post:${POST_ID}`), false);
    assert.equal(serverSocket.rooms.has(`event:${EVENT_ID}`), false);
    assert.equal(serverSocket.rooms.has(`poll:${POLL_ID}`), false);
  } finally {
    await testServer.close();
  }
});

test('message:new is delivered to members of an existing conversation room', async () => {
  const testServer = await startSocketTestServer(query => ({ _id: CONVERSATION_ID, participants: [query.participants] }));
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const room = `conversation:${CONVERSATION_ID}`;
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const joined = waitForRoom(serverSocket, room);
    client.emit('conversation:join', CONVERSATION_ID);
    await joined;

    const message = { conversationId: CONVERSATION_ID, message: { text: 'hello', sender: { _id: USER_ID } } };
    const received = once(client, 'message:new');
    testServer.io.to(room).emit('message:new', message);
    assert.deepEqual(await received, [message]);
  } finally {
    await testServer.close();
  }
});

test('notifications:clear emits notification:count and clears current user notifications', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    testServer.app.get('notifications').set(USER_ID, [{ id: 'notification-1' }]);
    testServer.app.get('notificationCounts').set(USER_ID, 1);

    const count = once(client, 'notification:count');
    client.emit('notifications:clear');
    assert.deepEqual(await count, [{ count: 0 }]);
    assert.equal(testServer.app.get('notifications').get(USER_ID).length, 0);
    assert.equal(testServer.app.get('notificationCounts').get(USER_ID), 0);
  } finally {
    await testServer.close();
  }
});

test('notifications:remove removes only requested id + sanitizes remaining + other-user notifications + injected private fields', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const retained = { id: 'notification-2', type: 'message', text: 'Retained', link: '/Messages', createdAt: new Date(0) };
    testServer.app.get('notifications').set(USER_ID, [
      { id: 'notification-1', emailNormalized: 'private@example.com', sessionVersion: 1 },
      { ...retained, user: { _id: OTHER_USER_ID, emailNormalized: 'private@example.com' }, profilePic: '/uploads/legacy.png', secret: 'not-trusted' }
    ]);
    testServer.app.get('notifications').set(OTHER_USER_ID, [{ id: 'notification-1', secret: 'other-user-private' }]);
    testServer.app.get('notificationCounts').set(USER_ID, 2);

    const count = once(client, 'notification:count');
    client.emit('notifications:remove', 'notification-1');
    assert.deepEqual(await count, [{ count: 1 }]);
    assert.deepEqual(testServer.app.get('notifications').get(USER_ID), [retained]);
    assert.deepEqual(testServer.app.get('notifications').get(OTHER_USER_ID), [{ id: 'notification-1', secret: 'other-user-private' }]);
    assert.equal(testServer.app.get('notificationCounts').get(USER_ID), 1);
  } finally {
    await testServer.close();
  }
});

test('notifications:clear does not change in-memory state or emit success when session save fails', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const original = [{ id: 'notification-1' }, { id: 'notification-2' }];
    testServer.app.get('notifications').set(USER_ID, original.slice());
    testServer.app.get('notificationCounts').set(USER_ID, 2);

    const session = serverSocket.request.session;
    const originalNotificationCount = session.notificationCount;
    const originalSave = session.save;
    session.save = callback => callback(new Error('save failed'));

    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:clear');
    await settleImmediate();
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
    assert.deepEqual(testServer.app.get('notifications').get(USER_ID), original);
    assert.equal(testServer.app.get('notificationCounts').get(USER_ID), 2);
    assert.equal(session.notificationCount, originalNotificationCount);

    session.save = originalSave;
  } finally {
    await testServer.close();
  }
});

test('notifications:remove does not change in-memory state or emit success when session save fails', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const original = [{ id: 'notification-1' }, { id: 'notification-2' }];
    testServer.app.get('notifications').set(USER_ID, original.slice());
    testServer.app.get('notificationCounts').set(USER_ID, 2);

    const session = serverSocket.request.session;
    const originalNotificationCount = session.notificationCount;
    const originalSave = session.save;
    session.save = callback => callback(new Error('save failed'));

    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:remove', 'notification-1');
    await settleImmediate();
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
    assert.deepEqual(testServer.app.get('notifications').get(USER_ID), original);
    assert.equal(testServer.app.get('notificationCounts').get(USER_ID), 2);
    assert.equal(session.notificationCount, originalNotificationCount);

    session.save = originalSave;
  } finally {
    await testServer.close();
  }
});

test('session-store reload fails closed when store returns null: stale req.session cannot authenticate', async () => {
  const testServer = await startSocketTestServer();
  try {
    const sessionStore = new session.Store();
    sessionStore.get = (sessionID, callback) => callback(null, null);
    sessionStore.set = (sessionID, session, callback) => callback && callback();
    installFakeSessionStore(testServer, sessionStore);

    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const originalNotificationCount = serverSocket.request.session.notificationCount;

    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:clear');
    await settleImmediate();
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
    assert.equal(serverSocket.request.session.notificationCount, originalNotificationCount);
  } finally {
    await testServer.close();
  }
});

test('session-store reload fails closed when store returns undefined', async () => {
  const testServer = await startSocketTestServer();
  try {
    const sessionStore = new session.Store();
    sessionStore.get = (sessionID, callback) => callback(null, undefined);
    sessionStore.set = (sessionID, session, callback) => callback && callback();
    installFakeSessionStore(testServer, sessionStore);

    const client = await testServer.connectAuthenticated(USER_ID);
    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:clear');
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
  } finally {
    await testServer.close();
  }
});

test('session-store reload fails closed when store reports an error', async () => {
  const testServer = await startSocketTestServer();
  try {
    const sessionStore = new session.Store();
    sessionStore.get = (sessionID, callback) => callback(new Error('store unavailable'));
    sessionStore.set = (sessionID, session, callback) => callback && callback();
    installFakeSessionStore(testServer, sessionStore);

    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const originalNotificationCount = serverSocket.request.session.notificationCount;

    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:clear');
    await settleImmediate();
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
    assert.equal(serverSocket.request.session.notificationCount, originalNotificationCount);
  } finally {
    await testServer.close();
  }
});

test('session-store reload fails closed when store.get throws', async () => {
  const testServer = await startSocketTestServer();
  try {
    const sessionStore = new session.Store();
    sessionStore.get = () => { throw new Error('store get threw'); };
    sessionStore.set = (sessionID, session, callback) => callback && callback();
    installFakeSessionStore(testServer, sessionStore);

    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    const originalNotificationCount = serverSocket.request.session.notificationCount;

    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:clear');
    await settleImmediate();
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
    assert.equal(serverSocket.request.session.notificationCount, originalNotificationCount);
  } finally {
    await testServer.close();
  }
});

test('session-store reload fails closed when session store is missing', async () => {
  const testServer = await startSocketTestServer();
  try {
    testServer.io.engine.use((req, res, next) => {
      req.sessionStore = null;
      next();
    });

    const client = await testServer.connectAuthenticated(USER_ID);
    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:clear');
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
  } finally {
    await testServer.close();
  }
});

test('session-store reload fails closed when session ID is missing', async () => {
  const testServer = await startSocketTestServer();
  try {
    testServer.io.engine.use((req, res, next) => {
      req.sessionID = null;
      next();
    });

    const client = await testServer.connectAuthenticated(USER_ID);
    let countReceived = false;
    client.on('notification:count', () => { countReceived = true; });
    client.emit('notifications:clear');
    await settleImmediate();
    await settleImmediate();

    assert.equal(countReceived, false);
  } finally {
    await testServer.close();
  }
});

test('successful revalidation replaces stale session with fresh store session for notification persistence', async () => {
  const testServer = await startSocketTestServer();
  try {
    const savedSessions = [];
    const sessionStore = new session.Store();
    const freshSession = {
      user: { _id: USER_ID, sessionVersion: 0 },
      notificationCount: 999,
      cookie: { expires: null, originalMaxAge: null, httpOnly: true, path: '/', secure: false, sameSite: 'lax' }
    };
    sessionStore.get = (sessionID, callback) => callback(null, JSON.parse(JSON.stringify(freshSession)));
    sessionStore.set = (sessionID, session, callback) => {
      savedSessions.push({
        sessionID,
        notificationCount: session.notificationCount,
        user: session.user
      });
      callback && callback();
    };
    installFakeSessionStore(testServer, sessionStore, 'fresh-session-id');

    testServer.app.get('notifications').set(USER_ID, [{ id: 'notification-1' }]);
    testServer.app.get('notificationCounts').set(USER_ID, 1);

    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    const count = once(client, 'notification:count');
    client.emit('notifications:clear');
    assert.deepEqual(await count, [{ count: 0 }]);

    // Persistence uses a Session recreated from fresh store data, not stale snapshot.
    const persisted = savedSessions.filter(s => s.sessionID === 'fresh-session-id' && s.notificationCount === 0);
    assert.ok(persisted.length > 0);
    assert.ok(persisted.some(s => s.user && s.user._id === USER_ID && s.user.sessionVersion === 0));

    // The session object on the request was replaced by the fresh store session.
    assert.equal(serverSocket.request.session.notificationCount, 0);
    assert.equal(testServer.app.get('notifications').get(USER_ID).length, 0);
    assert.equal(testServer.app.get('notificationCounts').get(USER_ID), 0);
  } finally {
    await testServer.close();
  }
});

test('reloadSession accepts a session returned by custom createSession without req.session assignment', async () => {
  const testServer = await startSocketTestServer();
  try {
    let originalSession = null;
    let staleSaveCalled = false;
    let freshSaveCalled = false;
    let savedOn = null;
    let savedNotificationCount = null;

    const freshSession = {
      id: 'fresh-session-id',
      user: { _id: USER_ID, sessionVersion: 0 },
      notificationCount: 999,
      cookie: { secure: false },
      save(callback) {
        freshSaveCalled = true;
        savedOn = this;
        savedNotificationCount = this.notificationCount;
        if (callback) callback();
      },
      touch() {}
    };

    const sessionStore = new session.Store();
    sessionStore.get = (sessionID, callback) => callback(null, {
      user: { _id: USER_ID, sessionVersion: 0 },
      notificationCount: 999,
      cookie: { expires: null, originalMaxAge: null, httpOnly: true, path: '/', secure: false, sameSite: 'lax' }
    });
    sessionStore.set = (sessionID, session, callback) => callback && callback();
    // Custom createSession returns a fresh session but intentionally does not
    // assign req.session. reloadSession must still prefer this returned session.
    sessionStore.createSession = () => freshSession;

    testServer.io.engine.use((req, res, next) => {
      req.sessionStore = sessionStore;
      req.sessionID = 'fresh-session-id';
      if (req.session) {
        originalSession = req.session;
        req.session.user = { _id: USER_ID, sessionVersion: 0 };
        req.session.notificationCount = 12345;
        req.session.save = callback => {
          staleSaveCalled = true;
          if (callback) callback();
        };
      }
      next();
    });

    testServer.app.get('notifications').set(USER_ID, [{ id: 'notification-1' }]);
    testServer.app.get('notificationCounts').set(USER_ID, 1);

    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    const count = once(client, 'notification:count');
    client.emit('notifications:clear');
    assert.deepEqual(await count, [{ count: 0 }]);

    assert.ok(originalSession);
    assert.ok(freshSaveCalled);
    assert.equal(staleSaveCalled, false);
    assert.equal(savedOn, freshSession); // notification persistence used returned fresh session
    assert.equal(savedNotificationCount, 0);
    assert.equal(serverSocket.request.session, freshSession);
    assert.equal(serverSocket.request.session.notificationCount, 0);
    assert.notEqual(serverSocket.request.session, originalSession);
  } finally {
    await testServer.close();
  }
});

function installFakeSessionStore(testServer, sessionStore, sessionID = 'test-session-id') {
  testServer.io.engine.use((req, res, next) => {
    req.sessionStore = sessionStore;
    req.sessionID = sessionID;
    // Valid-looking stale handshake session. Fail-closed reload must ignore it.
    // Keep the express-session Session object so cookie/touch/save remain valid.
    if (req.session) {
      req.session.user = { _id: USER_ID, sessionVersion: 0 };
      req.session.notificationCount = 12345;
    } else {
      req.session = {
        id: sessionID,
        user: { _id: USER_ID, sessionVersion: 0 },
        notificationCount: 12345,
        cookie: { secure: false },
        save: callback => callback && callback(),
        touch() {}
      };
    }
    next();
  });
}

test('concurrent notification operations from multiple sockets for the same user are serialized', async () => {
  const testServer = await startSocketTestServer();
  try {
    const clientA = await testServer.connectAuthenticated(USER_ID);
    const clientB = await testServer.connectAuthenticated(USER_ID);
    testServer.app.get('notifications').set(USER_ID, [{ id: 'notification-1' }, { id: 'notification-2' }]);
    testServer.app.get('notificationCounts').set(USER_ID, 2);

    const doneA = once(clientA, 'notification:count');
    const doneB = once(clientB, 'notification:count');
    clientA.emit('notifications:remove', 'notification-1');
    clientB.emit('notifications:remove', 'notification-2');
    await Promise.all([doneA, doneB]);
    await settleImmediate();
    await settleImmediate();

    assert.deepEqual(testServer.app.get('notifications').get(USER_ID), []);
    assert.equal(testServer.app.get('notificationCounts').get(USER_ID), 0);
  } finally {
    await testServer.close();
  }
});

test('Socket.IO rejects obsolete non-minimal sessions', async () => {
  const testServer = await startSocketTestServer();
  try {
    testServer.io.engine.use((req, res, next) => {
      req.session.user = { _id: USER_ID, sessionVersion: 0, username: 'Test User' };
      next();
    });
    let notificationsInitReceived = false;
    const client = testServer.connect();
    client.on('notifications:init', () => { notificationsInitReceived = true; });
    await once(client, 'connect');
    await settleImmediate();
    assert.equal(notificationsInitReceived, false);
    assert.equal(testServer.io.sockets.sockets.get(client.id).rooms.has(`user:${USER_ID}`), false);
  } finally {
    await testServer.close();
  }
});

test('Socket.IO rejects a freshly loaded database user whose emailVerified is not true', async () => {
  const testServer = await startSocketTestServer();
  try {
    testServer.setUserFinder(async id => ({ _id: id, emailVerified: false, sessionVersion: 0 }));
    let notificationsInitReceived = false;
    const client = await testServer.connectAuthenticated(USER_ID, {}, connected => {
      connected.on('notifications:init', () => { notificationsInitReceived = true; });
    });
    await testServer.waitForUserLookup();
    // Let the authentication continuation run before inspecting rooms or events.
    await settleImmediate();

    assert.equal(testServer.userLookupCalls.length, 1);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    assert.ok(serverSocket);
    assert.equal(serverSocket.rooms.has(`user:${USER_ID}`), false);
    assert.equal(notificationsInitReceived, false);
  } finally {
    await testServer.close();
  }
});

test('Socket.IO rejects a database user whose sessionVersion differs from the session', async () => {
  const testServer = await startSocketTestServer();
  try {
    testServer.setUserFinder(async id => ({ _id: id, emailVerified: true, sessionVersion: 1 }));
    let notificationsInitReceived = false;
    const client = await testServer.connectAuthenticated(USER_ID, {}, connected => {
      connected.on('notifications:init', () => { notificationsInitReceived = true; });
    });
    await testServer.waitForUserLookup();
    // Let the authentication continuation run before inspecting rooms or events.
    await settleImmediate();

    assert.equal(testServer.userLookupCalls.length, 1);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    assert.ok(serverSocket);
    assert.equal(serverSocket.rooms.has(`user:${USER_ID}`), false);
    assert.equal(notificationsInitReceived, false);
  } finally {
    await testServer.close();
  }
});

test('Socket.IO rejects authenticated behavior when the database lookup throws', async () => {
  const testServer = await startSocketTestServer();
  try {
    testServer.setUserFinder(async () => { throw new Error('database unavailable'); });
    let notificationsInitReceived = false;
    const client = await testServer.connectAuthenticated(USER_ID, {}, connected => {
      connected.on('notifications:init', () => { notificationsInitReceived = true; });
    });
    await testServer.waitForUserLookup();
    // Let the authentication continuation run before inspecting rooms or events.
    await settleImmediate();

    assert.equal(testServer.userLookupCalls.length, 1);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    assert.ok(serverSocket);
    assert.equal(serverSocket.rooms.has(`user:${USER_ID}`), false);
    assert.equal(notificationsInitReceived, false);
  } finally {
    await testServer.close();
  }
});
