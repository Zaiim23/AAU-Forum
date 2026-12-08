'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const VIEWS = path.join(__dirname, '../../views');
const CURRENT_ID = '0123456789abcdef01234567';
const OWNER_ID = '0123456789abcdef01234568';
const OTHER_ID = '0123456789abcdef0123456a';
const EVENT_ID = '0123456789abcdef01234569';

function locals(extra = {}) {
  return {
    csrfToken: 'a'.repeat(64),
    cspNonce: 'test-nonce',
    currentUser: { _id: CURRENT_ID, username: 'Current' },
    notifications: [],
    notificationCount: 0,
    formatDate: () => 'Jan 1, 2027, 10:00',
    safeLocalUrl: value => (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? value : '#'),
    safeImageUrl: () => null,
    safeProfileHref: id => `/profile/${id}`,
    active: 'events',
    ...extra
  };
}

function eventFor(attending) {
  return {
    _id: EVENT_ID,
    userId: { _id: OWNER_ID, username: 'Owner', semester: 'Student' },
    picture: null,
    title: 'Study session',
    description: 'Description',
    tags: [],
    dateFor: new Date('2027-01-01T10:00:00Z'),
    location: 'Room',
    attending,
    comments: [],
    createdAt: new Date('2026-12-01T10:00:00Z')
  };
}

const attendingUser = { _id: CURRENT_ID, username: 'Current' };
const otherUser = { _id: OTHER_ID, username: 'Other' };

test('events list sends an explicit attend action and an explicit leave action', async () => {
  const attendHtml = await ejs.renderFile(path.join(VIEWS, 'events.ejs'), locals({ events: [eventFor([otherUser])] }));
  assert.match(attendHtml, new RegExp(`action="/attendEvent/${EVENT_ID}"`));
  assert.match(attendHtml, /name="action" value="attend"/);
  assert.doesNotMatch(attendHtml, /name="action" value="leave"/);
  assert.match(attendHtml, />Attend</);

  const leaveHtml = await ejs.renderFile(path.join(VIEWS, 'events.ejs'), locals({ events: [eventFor([attendingUser])] }));
  assert.match(leaveHtml, /name="action" value="leave"/);
  assert.match(leaveHtml, />Leave Event</);
});

test('event detail sends an explicit attend action and an explicit leave action', async () => {
  const attendHtml = await ejs.renderFile(path.join(VIEWS, 'event.ejs'), locals({ event: eventFor([otherUser]) }));
  assert.match(attendHtml, new RegExp(`action="/attendEvent/${EVENT_ID}"`));
  assert.match(attendHtml, /name="action" value="attend"/);
  assert.doesNotMatch(attendHtml, /name="action" value="leave"/);
  assert.match(attendHtml, />Attend</);

  const leaveHtml = await ejs.renderFile(path.join(VIEWS, 'event.ejs'), locals({ event: eventFor([attendingUser]) }));
  assert.match(leaveHtml, /name="action" value="leave"/);
  assert.match(leaveHtml, />Leave Event</);
});
