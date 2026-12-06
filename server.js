require('dotenv').config();

const http = require('http');
const session = require('express-session');
const { Server } = require('socket.io');
const connectDatabase = require('./config/database');
const { Conversation } = require('./models/noteModel');
const { createApp } = require('./appFactory');

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'development-only-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 7 }
});

const app = createApp({ sessionMiddleware });
const server = http.createServer(app);
const io = new Server(server);

app.set('io', io);

io.engine.use(sessionMiddleware);
io.on('connection', socket => {
  const user = socket.request.session?.user;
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
    } catch (err) {
      console.error('Socket join error:', err.message);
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