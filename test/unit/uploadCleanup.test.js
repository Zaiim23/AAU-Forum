'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

const { createUser, updateSettings, createEvent } = require('../../controllers/noteController');
const { Event, dbUser } = require('../../models/noteModel');
const { createApp } = require('../helpers/http');
const { createControllerResponse } = require('../helpers/controller');

async function temporaryDirectory() { return fsp.mkdtemp(path.join(os.tmpdir(), 'aau-forum-cleanup-')); }

async function temporaryReqFile(directory, fieldName = 'picture') {
  const filename = `${'a'.repeat(32)}.png`;
  const destination = path.join(directory, filename);
  await fsp.writeFile(destination, Buffer.from('partial or validated output'));
  return { fieldname: fieldName, filename, path: destination, originalname: 'attacker.png', mimetype: 'image/png' };
}

test('registration does not accept or store uploaded profile pictures; shared default is used', async () => {
  const directory = await temporaryDirectory();
  try {
    const file = await temporaryReqFile(directory, 'profilePic');
    let created;
    const app = createApp();
    app.set('userModel', { async exists() { return false; }, async create(user) { created = user; return { _id: 'user-1', ...user }; } });
    app.set('emailOtpService', { async requestOtp() {} });
    const req = {
      app,
      body: { email: 'user@example.com', username: 'Test', semester: 'Student', profilePic: '/uploads/evil.png', removeProfilePic: 'on' },
      file,
      user: { _id: 'user-1' }
    };
    const res = createControllerResponse();

    await createUser(req, res);
    assert.equal(res.statusCode, 202);
    assert.equal(created.profilePic, '/images/default.png');
    assert.notEqual(created.profilePic, `/uploads/${file.filename}`);
    assert.notEqual(created.profilePic, req.body.profilePic);
  } finally { await fsp.rm(directory, { recursive: true, force: true }); }
});

test('registration works normally without uploaded files', async () => {
  let created;
  const app = createApp();
  app.set('userModel', { async exists() { return false; }, async create(user) { created = user; return { _id: 'user-1', ...user }; } });
  app.set('emailOtpService', { async requestOtp() {} });
  const req = { app, body: { email: 'user@example.com', username: 'Test', semester: 'Student' } };
  const res = createControllerResponse();

  await createUser(req, res);
  assert.equal(res.statusCode, 202);
  assert.equal(created.profilePic, '/images/default.png');
});

test('settings cannot upload, change, or replace profile pictures; no profilePic update is persisted', async t => {
  const directory = await temporaryDirectory();
  try {
    const file = await temporaryReqFile(directory, 'profilePic');
    let receivedUpdate;
    const findByIdAndUpdate = t.mock.method(dbUser, 'findByIdAndUpdate', async (id, update) => { receivedUpdate = update; return { _id: id, ...update }; });
    t.after(() => findByIdAndUpdate.mock.restore());

    const req = {
      body: { username: 'Test', semester: 'Student', bio: '', profilePic: '/uploads/evil.png', removeProfilePic: 'on' },
      file,
      user: { _id: 'user-1', profilePic: '/uploads/legacy.png' }
    };
    const res = createControllerResponse();

    await updateSettings(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(receivedUpdate, 'profilePic'), false);
    assert.equal(receivedUpdate.profilePic, undefined);
  } finally { await fsp.rm(directory, { recursive: true, force: true }); }
});

test('rejected event creation removes validated upload', async t => {
  const directory = await temporaryDirectory();
  try {
    const file = await temporaryReqFile(directory, 'picture');
    const eventCreate = t.mock.method(Event, 'create', async () => { throw new Error('invalid event'); });
    t.after(() => eventCreate.mock.restore());
    const req = {
      body: { title: '', description: '', dateFor: '', location: '', tags: '' },
      file,
      user: { _id: 'user-1' }
    };
    const res = createControllerResponse();

    await createEvent(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(fs.existsSync(file.path), false);
  } finally { await fsp.rm(directory, { recursive: true, force: true }); }
});

test('successful event creation preserves validated event picture referenced by event', async t => {
  const directory = await temporaryDirectory();
  try {
    const file = await temporaryReqFile(directory, 'picture');
    let created;
    const eventCount = t.mock.method(Event, 'countDocuments', async () => 0);
    const eventCreate = t.mock.method(Event, 'create', async event => { created = event; return { _id: 'event-1', ...event }; });
    t.after(() => { eventCount.mock.restore(); eventCreate.mock.restore(); });
    const req = {
      body: { title: 'Event', description: 'Description', dateFor: new Date(Date.now() + 86400000).toISOString(), location: 'Room', tags: '' },
      file,
      user: { _id: '0123456789abcdef01234567' }
    };
    const res = createControllerResponse();

    await createEvent(req, res);
    assert.deepEqual(res.redirects, ['/Events']);
    assert.equal(created.picture, `/uploads/${file.filename}`);
    assert.equal(fs.existsSync(file.path), true);
  } finally { await fsp.rm(directory, { recursive: true, force: true }); }
});

test('successful event creation still works without event picture', async t => {
  let created;
  const eventCount = t.mock.method(Event, 'countDocuments', async () => 0);
  const eventCreate = t.mock.method(Event, 'create', async event => { created = event; return { _id: 'event-1', ...event }; });
  t.after(() => { eventCount.mock.restore(); eventCreate.mock.restore(); });
  const req = {
    body: { title: 'Event', description: 'Description', dateFor: new Date(Date.now() + 86400000).toISOString(), location: 'Room', tags: '' },
    user: { _id: '0123456789abcdef01234567' }
  };
  const res = createControllerResponse();

  await createEvent(req, res);
  assert.equal(created.picture, null);
});
