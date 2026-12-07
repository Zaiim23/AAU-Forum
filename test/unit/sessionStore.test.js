'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const ConnectMongo = require('connect-mongo');
const { MongoStore } = ConnectMongo;
const { createSessionStore, SESSION_COLLECTION_NAME } = require('../../services/sessionStore');
const { SESSION_MAX_AGE_MS } = require('../../services/sessionService');

test('Connect-mongo v6 CommonJS exports + client + collectionP contract; direct module invocation is not used', async () => {
  assert.equal(ConnectMongo.MongoStore, MongoStore);
  assert.equal(ConnectMongo.default, MongoStore);
  assert.equal(ConnectMongo.MongoStore, ConnectMongo.default);
  assert.equal(typeof MongoStore.create, 'function');
  assert.equal(typeof ConnectMongo.create, 'undefined'); // CommonJS receives named/default exports, not a callable module object.
  assert.equal(typeof ConnectMongo, 'object');

  const typeDeclarations = require('node:fs').readFileSync(
    require.resolve('connect-mongo/package.json').replace(/package\.json$/, 'dist/index.d.cts'),
    'utf8'
  );
  assert.ok(typeDeclarations.includes('client?: MongoClient;'));
  assert.ok(typeDeclarations.includes('collectionP: Promise<Collection<InternalSessionType<T>>>;'));
  assert.ok(typeDeclarations.includes('static create<U extends session.SessionData = session.SessionData>(options: ConnectMongoOptions<U>): MongoStore<U>;'));

  const client = new FakeClient();
  const store = MongoStore.create({ client, dbName: 'aau-forum-test', autoRemove: 'disabled' });
  assert.equal(store.options.client, client);
  assert.ok(store.collectionP instanceof Promise);
  const collection = await store.collectionP;
  assert.ok(collection);
  assert.deepEqual(client.collection.createIndexCalls, []);
  assert.equal(client.collection.documents.size, 0);
});

function callbackCall(method, store, ...args) {
  return new Promise((resolve, reject) => {
    store[method](...args, (error, value) => error ? reject(error) : resolve(value));
  });
}

class FakeCollection {
  constructor() { this.documents = new Map(); this.createIndexCalls = []; this.failure = null; }
  async findOne(query) {
    if (this.failure) throw this.failure;
    const document = this.documents.get(query._id);
    if (!document) return null;
    if (!query.$or) return document;

    const unexpired = query.$or.some(condition => {
      if (condition.expires?.$exists === false) return document.expires === undefined;
      if (condition.expires?.$gt instanceof Date) return document.expires instanceof Date && document.expires > condition.expires.$gt;
      return false;
    });
    return unexpired ? document : null;
  }
  async updateOne(filter, update, options) {
    if (this.failure) throw this.failure;
    void options;
    const existing = this.documents.get(filter._id);
    const value = { ...(existing || {}), ...update.$set, _id: filter._id };
    this.documents.set(filter._id, value);
    return { upsertedCount: existing ? 0 : 1, matchedCount: existing ? 1 : 0 };
  }
  async deleteOne(filter) {
    if (this.failure) throw this.failure;
    const deletedCount = this.documents.delete(filter._id) ? 1 : 0;
    return { deletedCount };
  }
  async createIndex(...args) { this.createIndexCalls.push(args); }
}

class FakeClient {
  constructor() { this.collection = new FakeCollection(); this.dbName = null; this.collectionName = null; this.closeCalls = 0; }
  db(dbName) {
    this.dbName = dbName;
    return {
      collection: collectionName => { this.collectionName = collectionName; return this.collection; }
    };
  }
  async close() { this.closeCalls += 1; }
}

test('createSessionStore uses existing client + explicit DB/sessions + seven-day TTL + disabled autoRemove + JSON; no index', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });

  assert.ok(store instanceof MongoStore);
  await store.collectionP;

  assert.equal(store.options.ttl, SESSION_MAX_AGE_MS / 1000);
  assert.equal(store.options.autoRemove, 'disabled');
  assert.equal(store.options.stringify, true);
  assert.equal(store.options.collectionName, 'sessions');
  assert.equal(store.options.dbName, 'aau-forum-test');
  assert.equal(store.options.client, client);
  assert.equal(client.dbName, 'aau-forum-test');
  assert.equal(client.collectionName, 'sessions');
  assert.equal(SESSION_COLLECTION_NAME, 'sessions');
  assert.equal(SESSION_MAX_AGE_MS / 1000, 7 * 24 * 60 * 60);
  assert.deepEqual(client.collection.createIndexCalls, []);
  assert.equal(client.closeCalls, 0); // Connect-mongo close() is not called for shared clients.
});

test('MongoStore round trip preserves minimal user + CSRF + notificationCount + cookie + expires; set/get/touch/destroy', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });
  const expires = new Date(Date.now() + 60_000).toISOString();
  const sessionValue = {
    user: { _id: '0123456789abcdef01234567', sessionVersion: 4 },
    csrfToken: 'a'.repeat(64),
    notificationCount: 2,
    cookie: { originalMaxAge: SESSION_MAX_AGE_MS, expires, httpOnly: true, secure: true, sameSite: 'lax', path: '/' }
  };

  await callbackCall('set', store, 'session-id', sessionValue);
  const storedDocument = client.collection.documents.get('session-id');
  assert.ok(storedDocument);
  assert.equal(typeof storedDocument.session, 'string');
  const serialized = JSON.parse(storedDocument.session);
  assert.deepEqual(serialized.user, sessionValue.user);
  assert.equal(Object.keys(serialized.user).length, 2);
  assert.equal(serialized.csrfToken, sessionValue.csrfToken);
  assert.equal(serialized.notificationCount, 2);
  assert.deepEqual(serialized.cookie, sessionValue.cookie);
  assert.ok(storedDocument.expires instanceof Date);
  assert.equal(storedDocument.expires.toISOString(), expires);

  const loaded = await callbackCall('get', store, 'session-id');
  assert.deepEqual(loaded, sessionValue);

  const laterExpiry = new Date(Date.now() + 120_000).toISOString();
  await callbackCall('touch', store, 'session-id', { ...sessionValue, cookie: { ...sessionValue.cookie, expires: laterExpiry } });
  assert.equal(client.collection.documents.get('session-id').expires.toISOString(), laterExpiry);

  await callbackCall('destroy', store, 'session-id');
  assert.equal(client.collection.documents.has('session-id'), false);
  assert.equal(await callbackCall('get', store, 'session-id'), null);
});

test('expired sessions are rejected; malformed serialized sessions report failure closed', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });
  await callbackCall('set', store, 'expired', { cookie: { expires: new Date(Date.now() + 60_000).toISOString() } });
  client.collection.documents.get('expired').expires = new Date(0);
  assert.equal(await callbackCall('get', store, 'expired'), null);

  client.collection.documents.set('malformed', { _id: 'malformed', session: '{not-json', expires: new Date(Date.now() + 60_000) });
  await assert.rejects(() => callbackCall('get', store, 'malformed'));
});

test('session get failures propagate', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });
  await store.collectionP;
  client.collection.failure = new Error('read failed');
  await assert.rejects(() => callbackCall('get', store, 'id'), /read failed/);
});

test('session set failures propagate', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });
  await store.collectionP;
  client.collection.failure = new Error('write failed');
  await assert.rejects(() => callbackCall('set', store, 'id', { cookie: {} }), /write failed/);
});

test('session touch failures propagate', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });
  await store.collectionP;
  client.collection.failure = new Error('touch failed');
  await assert.rejects(() => callbackCall('touch', store, 'id', { cookie: {} }), /touch failed/);
});

test('session destroy failures propagate', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });
  await store.collectionP;
  client.collection.failure = new Error('destroy failed');
  await assert.rejects(() => callbackCall('destroy', store, 'id'), /destroy failed/);
});

test('session regenerate destroys old ID + prepares new ID', async () => {
  const client = new FakeClient();
  const store = createSessionStore({ client, dbName: 'aau-forum-test' });
  await store.collectionP;
  client.collection.documents.set('old-id', { _id: 'old-id', session: '{}' });

  // Connect-mongo inherits express-session Store.regenerate. Supply an in-memory generated session.
  const req = { sessionID: 'old-id', session: { user: { secret: 'discard' } } };
  store.generate = request => { request.sessionID = 'new-id'; request.session = {}; };
  await callbackCall('regenerate', store, req); // callbackCall appends callback; regenerate uses generated session.

  assert.equal(req.sessionID, 'new-id');
  assert.equal(client.collection.documents.has('old-id'), false);
});
