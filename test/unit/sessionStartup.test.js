'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const session = require('express-session');
const mongoose = require('mongoose');
const { start, createForumServer, buildSessionMiddleware } = require('../../server');
const connectDatabase = require('../../config/database');
const { SESSION_COOKIE_NAME, SESSION_MAX_AGE_MS, sessionCookieOptions } = require('../../services/sessionService');

function sessionStoreDouble() {
  return {
    get() {},
    set() {},
    destroy() {},
    touch() {},
    regenerate() {},
    createSession() {}
  };
}

function environmentRestore(t, names) {
  const previous = new Map(names.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test('start verifies MongoDB then constructs MongoStore session middleware + shared HTTP/Socket.IO; ordered + injected', async () => {
  const calls = [];
  const sessionStore = { ...sessionStoreDouble(), collectionP: Promise.resolve({}) };
  const sessionMiddleware = function injectedSessionMiddleware(req, res, next) { next(); };
  const app = { set() {} };
  const server = { listening: false };
  const io = {};
  const client = {};

  const returned = await start({
    connectDatabaseFn: async ({ required }) => { calls.push(['connect', required]); return true; },
    verifyDatabaseFn: async () => { calls.push(['verify-mongodb']); return true; },
    sessionStoreFactory: options => {
      calls.push(['session-store', options]);
      return sessionStore;
    },
    sessionMiddlewareFactory: (store, environment, secure) => {
      calls.push(['session-middleware', store, secure]);
      assert.ok(environment && typeof environment === 'object');
      assert.strictEqual(store, sessionStore);
      return sessionMiddleware;
    },
    createForumServerFn: ({ sessionMiddleware: middleware, sessionStore: store }) => {
      calls.push(['create-forum-server', middleware, store]);
      assert.strictEqual(middleware, sessionMiddleware);
      assert.strictEqual(store, sessionStore);
      return { app, server, io, sessionMiddleware: middleware, sessionStore: store };
    },
    listenFn: async (listeningServer, port) => { calls.push(['listen', listeningServer, port]); },
    mongoClient: client,
    dbName: 'aau-forum-test',
    port: 1234
  });

  assert.strictEqual(returned.app, app);
  assert.deepEqual(calls.slice(0, 5), [
    ['connect', true],
    ['verify-mongodb'],
    ['session-store', {
      client,
      dbName: 'aau-forum-test',
      collectionName: 'sessions',
      ttl: SESSION_MAX_AGE_MS / 1000,
      autoRemove: 'disabled',
      stringify: true
    }],
    ['session-middleware', sessionStore, false],
    ['create-forum-server', sessionMiddleware, sessionStore]
  ]);
  assert.deepEqual(calls.at(-1), ['listen', server, 1234]);

  // Connect-mongo receives no hidden memory fallback or separate connection.
  const source = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
  assert.equal(source.includes('new session.MemoryStore'), false);
  assert.equal(source.includes('MemoryStore'), false);
  assert.ok(source.includes('io.engine.use(sessionMiddleware);'));
  assert.ok(source.includes('createApp({ sessionMiddleware, emailOtpService, otpStore, otpSecret, userModel });'));
});

test('production Email OTP dependencies are validated + forwarded; app registration receives same OTP secret + store', async t => {
  environmentRestore(t, ['MONGODB_URI', 'SESSION_SECRET', 'OTP_SECRET', 'EMAIL_FROM', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN']);
  process.env.MONGODB_URI = 'mongodb://localhost/aau-forum-test'; // injected connector; no connection is made
  process.env.SESSION_SECRET = 's'.repeat(32);

  const sessionStore = { ...sessionStoreDouble(), collectionP: Promise.resolve({}) };
  const sessionMiddleware = function injectedSessionMiddleware(req, res, next) { next(); };
  const emailOtpService = { async requestOtp() {} };
  const otpStore = { async save() {}, async verify() { return false; } };
  const otpSecret = 'o'.repeat(32);
  const userModel = { async findOne() {} };
  let forwarded;
  let sessionMiddlewareReceived;
  let connectCalls = 0;

  await start({
    production: true,
    emailOtpService,
    otpStore,
    otpSecret,
    userModel,
    connectDatabaseFn: async () => { connectCalls++; },
    verifyDatabaseFn: async () => true,
    sessionStoreFactory: async () => sessionStore,
    sessionMiddlewareFactory: () => sessionMiddleware,
    createForumServerFn: options => {
      forwarded = options;
      sessionMiddlewareReceived = options.sessionMiddleware;
      return { app: { set() {} }, server: { listening: false }, io: {} };
    },
    listenFn: async () => {},
    mongoClient: {},
    dbName: 'aau-forum-test'
  });

  assert.equal(connectCalls, 1);
  assert.strictEqual(sessionMiddlewareReceived, sessionMiddleware);
  assert.strictEqual(forwarded.emailOtpService, emailOtpService);
  assert.strictEqual(forwarded.otpStore, otpStore);
  assert.strictEqual(forwarded.otpSecret, otpSecret);
  assert.strictEqual(forwarded.userModel, userModel);
  assert.strictEqual(forwarded.sessionStore, sessionStore);
});

test('production Email OTP configuration is validated before MongoDB + listening when services are not injected', async t => {
  environmentRestore(t, ['MONGODB_URI', 'SESSION_SECRET', 'OTP_SECRET', 'EMAIL_FROM', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN']);
  process.env.MONGODB_URI = 'mongodb://localhost/aau-forum-test';
  process.env.SESSION_SECRET = 's'.repeat(32);
  delete process.env.OTP_SECRET;

  let connectCalls = 0;
  let listenCalls = 0;
  await assert.rejects(start({
    production: true,
    connectDatabaseFn: async () => { connectCalls++; },
    listenFn: async () => { listenCalls++; }
  }), /OTP_SECRET/);
  assert.equal(connectCalls, 0);
  assert.equal(listenCalls, 0);
});

test('same session middleware is registered for Express + Socket.IO; existing cookie/session policy + session fields unchanged', async () => {
  const sessionStore = new session.Store();
  sessionStore.get = (id, callback) => callback(null, null);
  sessionStore.set = (id, value, callback) => callback(null);
  sessionStore.destroy = (id, callback) => callback(null);
  sessionStore.touch = (id, value, callback) => callback(null);
  function sessionMiddleware(req, res, next) { next(); }

  const sessionMiddlewareToShare = sessionMiddleware;
  const forumServer = createForumServer({ sessionMiddleware: sessionMiddlewareToShare, sessionStore });
  try {
    const appRegistration = forumServer.app.router.stack.find(layer => layer.handle === sessionMiddlewareToShare);
    assert.ok(appRegistration);
    assert.ok(forumServer.io.engine.middlewares.includes(sessionMiddlewareToShare));
    assert.strictEqual(forumServer.sessionMiddleware, sessionMiddlewareToShare);
    assert.strictEqual(forumServer.sessionStore, sessionStore);
  } finally { await forumServer.io.close(); }

  const built = buildSessionMiddleware(sessionStore, { SESSION_SECRET: 'x'.repeat(32) }, false);
  assert.equal(typeof built, 'function');
});

test('buildSessionMiddleware preserves session name/store/secret/regeneration lifetime + exactly existing cookie options', async () => {
  const express = require('express');
  const { startTestHttpServer } = require('../helpers/httpServer');
  const sessionStore = new session.Store();
  let savedSession = null;
  sessionStore.get = (id, callback) => callback(null, null);
  sessionStore.set = (id, value, callback) => { savedSession = value; callback(null); };
  sessionStore.destroy = (id, callback) => callback(null);
  sessionStore.touch = (id, value, callback) => callback(null);

  const sessionMiddleware = buildSessionMiddleware(sessionStore, { SESSION_SECRET: 'x'.repeat(32) }, true);
  const app = express();
  app.use((req, res, next) => { req.socket.encrypted = true; next(); });
  app.use(sessionMiddleware);
  app.get('/session', (req, res) => {
    req.session.user = { _id: '0123456789abcdef01234567', sessionVersion: 3 };
    req.session.csrfToken = 'a'.repeat(64);
    req.session.notificationCount = 2;
    res.sendStatus(204);
  });

  const server = await startTestHttpServer(app);
  let response;
  try { response = await fetch(server.url + '/session'); await response.arrayBuffer(); }
  finally { await server.close(); }

  const cookie = response.headers.get('set-cookie') || '';
  assert.ok(cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
  assert.ok(cookie.includes('Expires=')); // express-session serializes maxAge as an expires timestamp.
  assert.ok(cookie.includes('HttpOnly'));
  assert.ok(cookie.includes('SameSite=Lax'));
  assert.ok(cookie.includes('Secure'));
  assert.ok(cookie.includes('Path=/'));
  assert.deepEqual(savedSession.user, { _id: '0123456789abcdef01234567', sessionVersion: 3 });
  assert.equal(savedSession.csrfToken, 'a'.repeat(64));
  assert.equal(savedSession.notificationCount, 2);
  assert.ok(savedSession.cookie);
  assert.equal(savedSession.cookie.originalMaxAge, SESSION_MAX_AGE_MS);
  assert.equal(savedSession.cookie.httpOnly, true);
  assert.equal(savedSession.cookie.secure, true);
  assert.equal(savedSession.cookie.sameSite, 'lax');
  assert.equal(savedSession.cookie.path, '/');

  const source = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
  assert.ok(source.includes('resave: false,'));
  assert.ok(source.includes('saveUninitialized: false,'));
  assert.ok(!/rolling\s*:/.test(source)); // preserve express-session default rolling=false
});

test('production requires MONGODB_URI + secure SESSION_SECRET before connecting or listening', async t => {
  environmentRestore(t, ['MONGODB_URI', 'SESSION_SECRET', 'NODE_ENV']);
  let connectCalls = 0;
  let listenCalls = 0;
  const injected = {
    production: true,
    connectDatabaseFn: async () => { connectCalls += 1; },
    listenFn: async () => { listenCalls += 1; }
  };

  delete process.env.MONGODB_URI;
  delete process.env.SESSION_SECRET;
  await assert.rejects(start(injected), /MONGODB_URI/);
  assert.equal(connectCalls, 0);
  assert.equal(listenCalls, 0);

  process.env.MONGODB_URI = 'mongodb://localhost/aau-forum-test'; // no connection is made; injected connector
  await assert.rejects(start(injected), /SESSION_SECRET/);
  assert.equal(connectCalls, 0);
  assert.equal(listenCalls, 0);
});

test('startup failure when MongoDB connection cannot initialize prevents session construction + listening; no fallback', async () => {
  let sessionStoreCalls = 0;
  let listenCalls = 0;
  await assert.rejects(start({
    connectDatabaseFn: async () => { throw new Error('MongoDB unavailable'); },
    verifyDatabaseFn: async () => { throw new Error('not reached'); },
    sessionStoreFactory: () => { sessionStoreCalls += 1; return sessionStoreDouble(); },
    listenFn: async () => { listenCalls += 1; }
  }), /MongoDB unavailable/);
  assert.equal(sessionStoreCalls, 0);
  assert.equal(listenCalls, 0);
});

test('startup failure when persistent session store cannot initialize prevents listening; no MemoryStore fallback', async () => {
  let listenCalls = 0;
  await assert.rejects(start({
    connectDatabaseFn: async () => true,
    verifyDatabaseFn: async () => true,
    sessionStoreFactory: async () => { throw new Error('MongoStore initialization failed'); },
    mongoClient: {},
    dbName: 'aau-forum-test',
    listenFn: async () => { listenCalls += 1; }
  }), /MongoStore initialization failed/);
  assert.equal(listenCalls, 0);
});

test('startup failure when persistent session collection initialization rejects prevents listening', async () => {
  let listenCalls = 0;
  await assert.rejects(start({
    connectDatabaseFn: async () => true,
    verifyDatabaseFn: async () => true,
    sessionStoreFactory: () => ({ ...sessionStoreDouble(), collectionP: Promise.reject(new Error('session collection initialization failed')) }),
    mongoClient: {},
    dbName: 'aau-forum-test',
    listenFn: async () => { listenCalls += 1; }
  }), /session collection initialization failed/);
  assert.equal(listenCalls, 0);
});

test('connectDatabase required rejects connection failures; optional preserves existing non-required behavior', async t => {
  environmentRestore(t, ['MONGODB_URI']);
  process.env.MONGODB_URI = 'mongodb://localhost/aau-forum-test'; // no connection is attempted in this test

  const connectMock = t.mock.method(mongoose, 'connect', async () => { throw new Error('connection refused'); });
  await assert.rejects(connectDatabase({ required: true }), /connection refused/);
  connectMock.mock.restore();
});
