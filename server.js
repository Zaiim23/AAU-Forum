require('dotenv').config();

const http = require('http');
const session = require('express-session');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const connectDatabase = require('./config/database');
const { Conversation, dbUser } = require('./models/noteModel');
const { createApp } = require('./appFactory');
const {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  getSessionSecret,
  isProduction,
  sessionCookieOptions,
  isMinimalSessionUser,
  isLegacySessionUser
} = require(require('node:path').join(__dirname, 'services', 'sessionService'));

const production = isProduction(process.env);
const sessionMiddleware = session({
  name: SESSION_COOKIE_NAME,
  secret: getSessionSecret(process.env, production ? 'production' : 'test'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    ...sessionCookieOptions(production),
    maxAge: SESSION_MAX_AGE_MS
  }
});

const app = createApp({ sessionMiddleware });
const server = http.createServer(app);
const io = new Server(server);

app.set('io', io);

io.engine.use(sessionMiddleware);
// TEMPORARY LEGACY COMPATIBILITY: same legacy/minimal distinction as HTTP middleware; always validate against MongoDB.
async function authenticateSocket(socket) {
  const session = socket.request.session;
  const sessionUser = session?.user;
  if (!sessionUser) return null;

  try {
    const userId = sessionUser._id?.toString?.();
    if (!userId || !mongoose.isValidObjectId(userId)) return null;

    const user = await dbUser.findById(userId);
    if (!user) return null;

    if (isMinimalSessionUser(sessionUser)) {
      if (user.emailVerified !== true) return null;
      if (!Number.isSafeInteger(user.sessionVersion) || user.sessionVersion < 0) return null;
      if (user.sessionVersion !== sessionUser.sessionVersion) return null;
      return user;
    }

    if (isLegacySessionUser(session, sessionUser)) return user;
    return null;
  } catch {
    // Do not expose database errors or internal details to socket clients.
    return null;
  }
}

io.on('connection', async socket => {
  const user = await authenticateSocket(socket);
  if (!user) return;

  const userId = user._id.toString();
  socket.join(`user:${userId}`);
  socket.emit('notifications:init', {
    notifications: app.get('notifications').get(userId) || [],
    count: app.get('notificationCounts').get(userId) || 0
  });
  socket.on('conversation:join', async id => {
    try {
      const conversation = await Conversation.findOne({ _id: id, participants: userId });
      if (conversation) socket.join(`conversation:${id}`);
    } catch {
      // Do not expose database errors or internal details to socket clients.
    }
  });
  socket.on('post:join', id => socket.join(`post:${id}`));
  socket.on('event:join', id => socket.join(`event:${id}`));
  socket.on('poll:join', id => socket.join(`poll:${id}`));
  socket.on('notifications:clear', () => clearNotifications(app, io, userId, socket.request.session));
  socket.on('notifications:remove', notificationId => {
    const list = app.get('notifications').get(userId) || [];
    app.get('notifications').set(userId, list.filter(item => item.id !== notificationId));
    updateNotificationCount(app, io, userId, socket.request.session);
  });
});

function updateNotificationCount(appInstance, ioInstance, userId, sessionObject) {
  const list = appInstance.get('notifications').get(userId) || [];
  appInstance.get('notificationCounts').set(userId, list.length);
  sessionObject.notificationCount = list.length;
  sessionObject.save(() => {});
  ioInstance.to(`user:${userId}`).emit('notification:count', { count: list.length });
}

function clearNotifications(appInstance, ioInstance, userId, sessionObject) {
  appInstance.get('notifications').set(userId, []);
  updateNotificationCount(appInstance, ioInstance, userId, sessionObject);
}

async function start() {
  await connectDatabase();
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, () => console.log(`Server running on http://localhost:${port}`));
}

if (require.main === module) start();

module.exports = { app, server, io, updateNotificationCount, clearNotifications };