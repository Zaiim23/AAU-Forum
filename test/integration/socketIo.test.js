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
const CONVERSATION_ID = 'conversation-1';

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
        }
      };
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
      return require(id);
    },
    process: { env: {} },
    module: { exports: {} },
    exports: {},
    __dirname: repositoryRoot,
    console: { log: noop, error: noop, warn: noop }
  };

  vm.runInNewContext(serverSource, sandbox, { filename: 'server.js' });

  return {
    app,
    server: sandbox.module.exports.server,
    io: sandbox.module.exports.io,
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
  const { app, server, io, conversationCalls, userLookupCalls, waitForUserLookup, setUserFinder, waitForConversationCall } = createSocketTestServer(conversationFinder, dbUserFinder);
  const clients = new Set();
  let testUserId = null;

  io.engine.use((req, res, next) => {
    if (testUserId && req.session) {
      req.session.user = { _id: testUserId, sessionVersion: 0 };
      req.session.notificationCount = req.session.notificationCount || 0;
      if (typeof req.session.save !== 'function') req.session.save = callback => callback && callback();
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

  async function close() {
    for (const client of [...clients]) {
      client.close();
    }
    clients.clear();
    await io.close();
    await closeServer(server);
  }

  return { app, server, io, url, conversationCalls, userLookupCalls, waitForUserLookup, setUserFinder, waitForConversationCall, setSession, connect, connectAuthenticated, close };
}

async function settleImmediate() {
  await new Promise(resolve => setImmediate(resolve));
}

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

test('authenticated sockets receive notifications:init with current notification data and count', async () => {
  const testServer = await startSocketTestServer();
  try {
    const notification = { id: 'notification-1', text: 'hello' };
    testServer.app.get('notifications').set(USER_ID, [notification]);
    testServer.app.get('notificationCounts').set(USER_ID, 1);

    let notificationsInit;
    const client = await testServer.connectAuthenticated(USER_ID, {}, connectedClient => {
      notificationsInit = once(connectedClient, 'notifications:init');
    });
    const [payload] = await notificationsInit;

    assert.deepEqual(payload, { notifications: [notification], count: 1 });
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
    client.emit('conversation:join', 'invalid');
    await testServer.waitForConversationCall(1);

    const serverSocket = testServer.io.sockets.sockets.get(client.id);
    assert.equal(serverSocket.rooms.has('conversation:invalid'), false);
    assert.equal(testServer.conversationCalls.length, 1);
  } finally {
    await testServer.close();
  }
});

test('existing post, event and poll room joining works for authenticated sockets', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    const serverSocket = testServer.io.sockets.sockets.get(client.id);

    const postJoined = waitForRoom(serverSocket, 'post:post-1');
    const eventJoined = waitForRoom(serverSocket, 'event:event-1');
    const pollJoined = waitForRoom(serverSocket, 'poll:poll-1');
    client.emit('post:join', 'post-1');
    client.emit('event:join', 'event-1');
    client.emit('poll:join', 'poll-1');
    await Promise.all([postJoined, eventJoined, pollJoined]);

    assert.equal(serverSocket.rooms.has('post:post-1'), true);
    assert.equal(serverSocket.rooms.has('event:event-1'), true);
    assert.equal(serverSocket.rooms.has('poll:poll-1'), true);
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

test('notifications:remove removes only the requested notification id for current user', async () => {
  const testServer = await startSocketTestServer();
  try {
    const client = await testServer.connectAuthenticated(USER_ID);
    testServer.app.get('notifications').set(USER_ID, [{ id: 'notification-1' }, { id: 'notification-2' }]);
    testServer.app.get('notificationCounts').set(USER_ID, 2);

    const count = once(client, 'notification:count');
    client.emit('notifications:remove', 'notification-1');
    assert.deepEqual(await count, [{ count: 1 }]);
    assert.deepEqual(testServer.app.get('notifications').get(USER_ID), [{ id: 'notification-2' }]);
    assert.equal(testServer.app.get('notificationCounts').get(USER_ID), 1);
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
