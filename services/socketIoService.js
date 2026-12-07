'use strict';

const { createHash } = require('node:crypto');
const mongoose = require('mongoose');

const USER_ROOM_PREFIX = 'user:';
const SESSION_ROOM_PREFIX = 'session:';

function isValidObjectId(value) {
  try {
    return mongoose.isObjectIdOrHexString(value);
  } catch {
    return false;
  }
}

function userRoom(userId) {
  return `${USER_ROOM_PREFIX}${userId.toString().toLowerCase()}`;
}

function sessionRoomName(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  // Do not expose the raw express-session identifier in a room name.
  const safeIdentifier = createHash('sha256').update(sessionId).digest('hex');
  return `${SESSION_ROOM_PREFIX}${safeIdentifier}`;
}

function disconnectSessionSockets(io, sessionId) {
  const room = sessionRoomName(sessionId);
  if (!room || !io || typeof io.in !== 'function') return false;

  try {
    const adapter = io.in(room);
    if (typeof adapter.disconnectSockets !== 'function') return false;
    adapter.disconnectSockets(true);
    return true;
  } catch {
    // Logout must not leak adapter/internal errors to the HTTP client.
    return false;
  }
}

function disconnectUserSockets(io, userId) {
  if (!isValidObjectId(userId) || !io || typeof io.in !== 'function') return false;

  try {
    const adapter = io.in(userRoom(userId));
    if (typeof adapter.disconnectSockets !== 'function') return false;
    adapter.disconnectSockets(true);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  isValidObjectId,
  userRoom,
  sessionRoomName,
  disconnectSessionSockets,
  disconnectUserSockets
};
