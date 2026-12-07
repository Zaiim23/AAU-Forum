'use strict';

// Connect-mongo v6 exposes MongoStore as a named CommonJS export (and as default).
const { MongoStore } = require('connect-mongo');
const { SESSION_MAX_AGE_MS } = require('./sessionService');

const SESSION_COLLECTION_NAME = 'sessions';

function createSessionStore({
  client,
  dbName,
  collectionName = SESSION_COLLECTION_NAME,
  ttl = SESSION_MAX_AGE_MS / 1000
} = {}) {
  if (!client) throw new TypeError('An existing connected MongoDB client is required.');
  if (typeof dbName !== 'string' || dbName.trim().length === 0) throw new TypeError('A MongoDB database name is required.');

  return MongoStore.create({
    client,
    dbName,
    collectionName,
    ttl,
    autoRemove: 'disabled',
    stringify: true
  });
}

module.exports = { SESSION_COLLECTION_NAME, createSessionStore };
