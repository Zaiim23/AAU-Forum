require('dotenv').config();

const http = require('http');
const session = require('express-session');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const { createRateLimiter } = require('./services/rateLimitService');
const connectDatabase = require('./config/database');
const { Conversation, dbUser } = require('./models/noteModel');
const { tPost, Event, Poll } = require('./models/noteModel');
const { canonicalObjectId, isValidObjectIdString } = require('./services/objectIdValidation');
const { createApp } = require('./appFactory');
const { createSessionStore } = require('./services/sessionStore');
const { createProductionEmailOtpDependencies } = require('./services/productionEmailOtp');
const { trackSessionOperations } = require('./services/sessionOperationTracker');
const { createGracefulShutdown, registerGracefulShutdown } = require('./services/gracefulShutdown');
const { logSafeError } = require('./services/safeLogging');
const { toPublicNotification } = require('./services/publicDto');
const { socketIoAllowRequest } = require('./middleware/originSecurity');
const {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  getSessionSecret,
  isProduction,
  sessionCookieOptions,
  isMinimalSessionUser
} = require(require('node:path').join(__dirname, 'services', 'sessionService'));

let app = null;
let server = null;
let io = null;
let activeSessionStore = null;
let sessionOperationTracker = { waitForIdle() { return Promise.resolve(); } };

function buildSessionMiddleware(sessionStore, environment = process.env, secure = isProduction(environment)) {
  return session({
    name: SESSION_COOKIE_NAME,
    secret: getSessionSecret(environment, secure ? 'production' : 'test'),
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      ...sessionCookieOptions(secure),
      maxAge: SESSION_MAX_AGE_MS
    }
  });
}

function createForumServer({
  sessionMiddleware,
  sessionStore = null,
  emailOtpService,
  otpStore,
  otpSecret,
  userModel
} = {}) {
  if (typeof sessionMiddleware !== 'function') throw new TypeError('sessionMiddleware must be a function.');

  app = createApp({ sessionMiddleware, emailOtpService, otpStore, otpSecret, userModel });
  server = http.createServer(app);
  io = new Server(server, {
    allowRequest(req, callback) {
      socketIoAllowRequest(req, callback, { trustProxy: app?.get('trust proxy') === 1 });
    }
  });
  activeSessionStore = sessionStore;

  app.set('io', io);
  io.engine.use(sessionMiddleware);
  registerSocketHandlers();

  return { app, server, io, sessionMiddleware, sessionStore };
}

async function closeSocketIoAndHttpServer() {
  if (io) { await io.close(); return; }
  if (server?.listening) {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}

function forceCloseConnections() {
  try { io?.disconnectSockets(true); } catch { /* Continue forced HTTP closure. */ }
  try { server?.closeAllConnections?.(); } catch { /* Continue shutdown. */ }
  try { server?.closeIdleConnections?.(); } catch { /* Continue shutdown. */ }
}

const shutdown = createGracefulShutdown({
  closeSocketIoAndHttpServer,
  waitForSessionOperations: () => sessionOperationTracker.waitForIdle(),
  disconnectDatabase: () => mongoose.disconnect(),
  forceClose: forceCloseConnections
});

async function authenticateSocket(socket) {
  const session = socket.request.session;
  const sessionUser = session?.user;
  if (!sessionUser) return null;

  try {
    if (!isMinimalSessionUser(sessionUser)) return null;
    const userId = sessionUser._id.toString();

    const user = await dbUser.findById(userId);
    if (!user) return null;
    if (user.emailVerified !== true) return null;
    if (!Number.isSafeInteger(user.sessionVersion) || user.sessionVersion < 0) return null;
    if (user.sessionVersion !== sessionUser.sessionVersion) return null;
    return user;
  } catch (error) {
    // Do not expose database errors or internal details to socket clients.
    logSafeError('Socket.IO authentication database check failed', error);
    return null;
  }
}

const protectedEventQueues = new WeakMap();
const notificationQueues = new Map();
const notificationSocketRateLimiter = createRateLimiter({
  limit: 30,
  windowMs: 5 * 60 * 1000,
  keyGenerator: userId => userId
});

function checkNotificationRateLimit(socket) {
  const userId = socket.data.userId;
  if (!userId) return false;
  const result = notificationSocketRateLimiter.check(`notifications:${userId}`);
  if (!result.allowed) {
    socket.emit('notification:rate-limited', { retryAfter: result.retryAfter });
    return false;
  }
  return true;
}

function registerSocketHandlers() {
  io.on('connection', async socket => {
  const user = await authenticateSocket(socket);
  if (!user) return;

  const userId = user._id.toString();
  socket.data.userId = userId;
  try { await socket.join(`user:${userId}`); }
  catch (error) { logSafeError('Socket.IO user room join failed', error); }
  socket.emit('notifications:init', {
    notifications: (app.get('notifications').get(userId) || [])
      .map(item => toPublicNotification(item))
      .filter(item => item !== null),
    count: app.get('notificationCounts').get(userId) || 0
  });
  socket.on('conversation:join', async id => {
    try {
      if (!isValidObjectIdString(id)) return;
      const conversationId = canonicalObjectId(id);
      const conversation = await Conversation.findOne({ _id: conversationId, participants: userId });
      if (conversation) await socket.join(`conversation:${conversationId}`);
    } catch (error) {
      // Do not expose database errors or internal details to socket clients.
      logSafeError('Socket.IO conversation membership check failed', error);
    }
  });
  // Room authorization matches the existing application access policy:
  // any authenticated, session-revalidated socket may join a room for a
  // resource that exists. Ownership is not required to view a post, event, or
  // poll, or to receive comment/attendance/vote updates for it. The incoming
  // id is validated strictly before querying MongoDB.
  socket.on('post:join', id => scheduleProtectedEvent(socket, async () => {
    if (!await requireRevalidatedAuthentication(socket)) return;
    if (!isValidObjectIdString(id)) return;
    const itemId = canonicalObjectId(id);
    if (!itemId) return;

    try {
      const post = await tPost.findById(itemId);
      if (!post) return;
    } catch {
      // Do not expose database errors or internal details to socket clients.
      return;
    }
    await socket.join(`post:${itemId}`);
  }));
  socket.on('event:join', id => scheduleProtectedEvent(socket, async () => {
    if (!await requireRevalidatedAuthentication(socket)) return;
    if (!isValidObjectIdString(id)) return;
    const itemId = canonicalObjectId(id);
    if (!itemId) return;

    try {
      const event = await Event.findById(itemId);
      if (!event) return;
    } catch {
      // Do not expose database errors or internal details to socket clients.
      return;
    }
    await socket.join(`event:${itemId}`);
  }));
  socket.on('poll:join', id => scheduleProtectedEvent(socket, async () => {
    if (!await requireRevalidatedAuthentication(socket)) return;
    if (!isValidObjectIdString(id)) return;
    const itemId = canonicalObjectId(id);
    if (!itemId) return;

    try {
      const poll = await Poll.findById(itemId);
      if (!poll) return;
    } catch {
      // Do not expose database errors or internal details to socket clients.
      return;
    }
    await socket.join(`poll:${itemId}`);
  }));
  socket.on('notifications:clear', () => scheduleProtectedEvent(socket, async () => {
    if (!await requireRevalidatedAuthentication(socket)) return;
    if (!checkNotificationRateLimit(socket)) return;
    await clearNotifications(app, io, socket.data.userId, socket.request.session);
  }));
  socket.on('notifications:remove', notificationId => scheduleProtectedEvent(socket, async () => {
    if (!await requireRevalidatedAuthentication(socket)) return;
    if (!checkNotificationRateLimit(socket)) return;

    await updateNotificationCount(
      app,
      io,
      socket.data.userId,
      socket.request.session,
      list => list.filter(item => item.id !== notificationId)
    );
  }));
  });
}

// Serialize protected events per socket so async revalidation, session reloads,
// room joins, and persistence cannot interleave on a single socket.
function scheduleProtectedEvent(socket, handler) {
  const previous = protectedEventQueues.get(socket) || Promise.resolve();
  const result = previous.then(() => handler()).catch(error => {
    logSafeError('Socket.IO protected event failed', error);
  });
  protectedEventQueues.set(socket, result);
  result.then(() => {
    if (protectedEventQueues.get(socket) === result) protectedEventQueues.delete(socket);
  });
  return result;
}

// Serialize notification operations per user across all sockets, because
// per-socket serialization alone cannot prevent concurrent mutations from
// multiple sockets belonging to the same user.
function scheduleNotificationOperation(userId, task) {
  const key = userId.toString();
  const previous = notificationQueues.get(key) || Promise.resolve();
  const result = previous.then(() => task()).catch(error => {
    logSafeError('Socket.IO notification operation failed', error);
    return false;
  });
  const tail = result.then(() => undefined, () => undefined);
  notificationQueues.set(key, tail);
  tail.then(() => {
    if (notificationQueues.get(key) === tail) notificationQueues.delete(key);
  });
  return result;
}

function saveSession(sessionObject) {
  return new Promise((resolve, reject) => {
    if (!sessionObject || typeof sessionObject.save !== 'function') {
      reject(new Error('Session is not persistable.'));
      return;
    }
    let settled = false;
    try {
      sessionObject.save(error => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      if (settled) return;
      settled = true;
      reject(error);
    }
  });
}

// Persist the proposed notification count first; restore the session property
// on failure. Callers must not mutate shared maps before this succeeds.
async function persistSessionNotificationCount(sessionObject, count) {
  const previousCount = sessionObject.notificationCount;
  sessionObject.notificationCount = count;
  try {
    await saveSession(sessionObject);
  } catch (error) {
    sessionObject.notificationCount = previousCount;
    throw error;
  }
}

async function updateNotificationCount(appInstance, ioInstance, userId, sessionObject, transform) {
  const key = userId.toString();
  return scheduleNotificationOperation(key, async () => {
    const notifications = appInstance.get('notifications');
    const notificationCounts = appInstance.get('notificationCounts');
    const currentList = (notifications.get(key) || [])
      .map(item => toPublicNotification(item))
      .filter(item => item !== null);
    const transformedList = typeof transform === 'function' ? transform(currentList.slice()) : currentList.slice();
    const list = (Array.isArray(transformedList) ? transformedList : [])
      .map(item => toPublicNotification(item))
      .filter(item => item !== null);
    const count = list.length;

    // Persist first; on failure leave both maps and session unchanged.
    try {
      await persistSessionNotificationCount(sessionObject, count);
    } catch (error) {
      // Do not emit a successful update when persistence fails. No internal
      // error details are exposed to clients.
      logSafeError('Session notification persistence failed', error);
      return false;
    }

    // Only commit in-memory state after a successful save.
    notifications.set(key, list);
    notificationCounts.set(key, count);
    ioInstance.to(`user:${key}`).emit('notification:count', { count });
    return true;
  });
}

async function clearNotifications(appInstance, ioInstance, userId, sessionObject) {
  return updateNotificationCount(appInstance, ioInstance, userId, sessionObject, () => []);
}

function recreateSessionFromStore(req, store, session) {
  // express-session v1.19.0 Store.createSession(req, sess) recreates a
  // Session, converts cookie data, assigns req.session, and returns it.
  if (typeof store.createSession === 'function') {
    return store.createSession(req, session);
  }

  // Custom stores without createSession: accept only the retrieved object.
  // Persistence remains safe because saveSession validates session.save.
  req.session = session;
  return session;
}

function reloadSession(socket) {
  const req = socket.request;
  const store = req?.sessionStore;
  const sessionID = req?.sessionID;

  // Fail closed: no session store or no valid session id => no session.
  if (!req || !store || typeof store.get !== 'function') return Promise.resolve(null);
  if (typeof sessionID !== 'string' || sessionID.length === 0) return Promise.resolve(null);

  return new Promise(resolve => {
    let called = false;
    try {
      store.get(sessionID, (error, session) => {
        if (called) return;
        called = true;

        // Any store error rejects; never fall back to req.session.
        if (error) {
          logSafeError('Session store read failed', error);
          resolve(null);
          return;
        }

        // Only accept a session successfully retrieved from the store.
        if (session === null || session === undefined || typeof session !== 'object') {
          resolve(null);
          return;
        }

        try {
          // Capture the original stale handshake session. Never accept it as
          // the result, even if req.session remains truthy.
          const originalSession = req.session;
          const recreated = recreateSessionFromStore(req, store, session);

          let freshSession = null;
          if (recreated && recreated !== originalSession) {
            // Prefer a session explicitly returned by store.createSession().
            freshSession = recreated;
          } else if (req.session && req.session !== originalSession) {
            // Some custom stores replace req.session but return nothing.
            // Only accept req.session if recreation actually replaced it.
            freshSession = req.session;
          }

          if (!freshSession || freshSession === originalSession) {
            // Fail closed if no verified fresh session can be established.
            resolve(null);
            return;
          }

          // Ensure subsequent operations (including notification persistence)
          // use the freshly retrieved session, not the stale handshake snapshot.
          req.session = freshSession;
          resolve(freshSession);
        } catch (error) {
          // Recreating a malformed session fails closed.
          logSafeError('Session restoration failed', error);
          resolve(null);
        }
      });
    } catch (error) {
      if (called) return;
      called = true;
      // Thrown store retrieval error rejects; never fall back to req.session.
      logSafeError('Session store read failed', error);
      resolve(null);
    }
  });
}

async function requireRevalidatedAuthentication(socket) {
  try {
    const session = await reloadSession(socket);
    const sessionUser = session?.user;
    if (!sessionUser) return false;
    if (!isMinimalSessionUser(sessionUser)) return false;

    const userId = sessionUser._id.toString();
    const user = await dbUser.findById(userId);
    if (!user) return false;
    if (user.emailVerified !== true) return false;
    if (!Number.isSafeInteger(user.sessionVersion) || user.sessionVersion < 0) return false;
    if (user.sessionVersion !== sessionUser.sessionVersion) return false;

    socket.data.userId = user._id.toString();
    return true;
  } catch (error) {
    // Do not expose database errors or internal details to socket clients.
    logSafeError('Socket.IO session revalidation failed', error);
    return false;
  }
}

async function verifyMongoDatabase() {
  if (mongoose.connection.readyState !== 1) throw new Error('MongoDB is not connected.');
  if (!mongoose.connection.db || !mongoose.connection.getClient()) throw new Error('MongoDB client is not available.');
  if (!mongoose.connection.name) throw new Error('MongoDB database name is required.');
  await mongoose.connection.db.admin().ping();
  return true;
}

async function listen(serverInstance, port) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error);
    serverInstance.once('error', onError);
    serverInstance.listen(port, () => {
      serverInstance.off('error', onError);
      console.log(`Server running on http://localhost:${port}`);
      resolve();
    });
  });
}

async function start(options = {}) {
  const production = options.production ?? isProduction(process.env);
  const connectDatabaseFn = options.connectDatabaseFn || connectDatabase;
  const verifyDatabaseFn = options.verifyDatabaseFn || verifyMongoDatabase;
  const sessionStoreFactory = options.sessionStoreFactory || createSessionStore;
  const sessionMiddlewareFactory = options.sessionMiddlewareFactory || buildSessionMiddleware;
  const createForumServerFn = options.createForumServerFn || createForumServer;
  const listenFn = options.listenFn || listen;

  let emailOtpService = options.emailOtpService;
  let otpStore = options.otpStore;
  let otpSecret = options.otpSecret;
  const userModel = options.userModel === undefined ? dbUser : options.userModel;

  // Validate configuration before opening MongoDB or listening for traffic.
  if (production) {
    if (!process.env.MONGODB_URI || !process.env.MONGODB_URI.trim()) throw new Error('MONGODB_URI is required.');
    getSessionSecret(process.env, 'production');

    const productionEmailOtp = createProductionEmailOtpDependencies(process.env, {
      emailOtpService,
      otpStore,
      otpSecret,
      OTPToken: options.OTPToken,
      emailDelivery: options.emailDelivery,
      transport: options.transport,
      oauth2Client: options.oauth2Client,
      fetchImpl: options.fetchImpl
    });
    emailOtpService = productionEmailOtp.emailOtpService;
    otpStore = productionEmailOtp.otpStore;
    otpSecret = productionEmailOtp.otpSecret;
  }

  await connectDatabaseFn({ required: true });
  await verifyDatabaseFn();

  const client = options.mongoClient || mongoose.connection.getClient();
  const dbName = options.dbName || mongoose.connection.name;
  if (!client) throw new Error('An existing connected MongoDB client is required.');
  if (typeof dbName !== 'string' || dbName.trim().length === 0) throw new Error('A MongoDB database name is required.');

  const sessionStore = await sessionStoreFactory({
    client,
    dbName,
    collectionName: 'sessions',
    ttl: SESSION_MAX_AGE_MS / 1000,
    autoRemove: 'disabled',
    stringify: true
  });
  if (!sessionStore) throw new Error('Persistent session store initialization failed.');
  for (const method of ['get', 'set', 'destroy', 'touch', 'regenerate', 'createSession']) {
    if (typeof sessionStore[method] !== 'function') throw new TypeError(`Persistent session store ${method}() is required.`);
  }

  // Connect-mongo constructs its collection promise immediately. Await its
  // non-writing collection initialization; autoRemove disabled creates no index.
  if (sessionStore.collectionP) await sessionStore.collectionP;

  const sessionMiddleware = sessionMiddlewareFactory(sessionStore, process.env, production);
  if (typeof sessionMiddleware !== 'function') throw new TypeError('Session middleware initialization failed.');

  sessionOperationTracker = trackSessionOperations(sessionStore);
  const forumServer = createForumServerFn({
    sessionMiddleware,
    sessionStore,
    emailOtpService,
    otpStore,
    otpSecret,
    userModel
  });
  activeSessionStore = sessionStore;
  const port = Number(options.port ?? process.env.PORT) || 3000;

  await listenFn(forumServer.server, port);
  return forumServer;
}

if (require.main === module) {
  registerGracefulShutdown(shutdown);
  start().catch(async error => {
    logSafeError('Unable to start AAU-Forum.', error);
    try { await shutdown(); }
    catch (shutdownError) { logSafeError('Startup cleanup failed.', shutdownError); }
    process.exitCode = 1;
  });
}

module.exports = {
  updateNotificationCount,
  clearNotifications,
  createForumServer,
  buildSessionMiddleware,
  start,
  shutdown,
  verifyMongoDatabase
};

Object.defineProperties(module.exports, {
  app: { enumerable: true, get() { return app; } },
  server: { enumerable: true, get() { return server; } },
  io: { enumerable: true, get() { return io; } },
  sessionStore: { enumerable: true, get() { return activeSessionStore; } }
});