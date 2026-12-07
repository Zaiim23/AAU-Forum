'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const repositoryRoot = path.resolve(__dirname, '../..');
const DEFAULT_PROFILE_IMAGE = '/images/default.png';
const id = '0123456789abcdef01234567';
const otherId = '0123456789abcdef01234568';

function render(relativePath, locals) {
  return ejs.renderFile(path.join(repositoryRoot, relativePath), locals);
}

test('all server-rendered profile images use /images/default.png regardless of legacy profilePic values', async () => {
  const shared = { formatDate: () => '', safeProfileHref: value => `/profile/${value}`, safeImageUrl: value => value };

  const header = await render('views/partials/header.ejs', {
    ...shared,
    currentUser: { _id: id, username: 'Legacy', profilePic: '/uploads/legacy.png' },
    notifications: [],
    notificationCount: 0,
    active: ''
  });
  assert.ok(header.includes(`src="${DEFAULT_PROFILE_IMAGE}"`));
  assert.equal(header.includes('/uploads/legacy.png'), false);

  const profile = await render('views/profile.ejs', {
    ...shared,
    profileUser: { _id: id, username: 'Legacy', semester: 'Student', profilePic: '/uploads/legacy.png', bio: '' },
    currentUser: null,
    notifications: [],
    notificationCount: 0,
    posts: [],
    events: [],
    polls: []
  });
  assert.ok(profile.includes(`src="${DEFAULT_PROFILE_IMAGE}"`));
  assert.equal(profile.includes('/uploads/legacy.png'), false);

  const comments = await render('views/partials/comments.ejs', {
    ...shared,
    item: { _id: id, comments: [{ _id: otherId, user: { _id: id, username: 'Legacy', profilePic: '/uploads/legacy.png' }, text: 'x', createdAt: new Date(0) }] },
    type: 'post',
    redirectTo: `/post/${id}`,
    currentUser: null,
    csrfToken: 'x'.repeat(64)
  });
  assert.ok(comments.includes(`src="${DEFAULT_PROFILE_IMAGE}"`));
  assert.equal(comments.includes('/uploads/legacy.png'), false);

  // Feeds and other profile contexts render only the shared default.
  for (const view of ['views/index.ejs', 'views/post.ejs', 'views/MyPosts.ejs', 'views/events.ejs', 'views/event.ejs', 'views/Polls.ejs', 'views/Messages.ejs']) {
    const source = fs.readFileSync(path.join(repositoryRoot, view), 'utf8');
    assert.equal(source.includes('.profilePic'), false, view);
    assert.equal(source.includes('profilePic'), false, view);
  }
});

test('frontend profile rendering uses shared default and registration/settings have no profile-picture uploads', () => {
  const appSource = fs.readFileSync(path.join(repositoryRoot, 'public/js/app.js'), 'utf8');
  assert.ok(appSource.includes(`avatar.src = '${DEFAULT_PROFILE_IMAGE}';`));
  assert.equal(appSource.includes('safeImageUrl(user.profilePic)'), false);

  const registration = fs.readFileSync(path.join(repositoryRoot, 'views/createAcc.ejs'), 'utf8');
  assert.equal(registration.includes('profilePic'), false);
  assert.equal(registration.includes('Profile Picture'), false);
  assert.equal(registration.includes('type="file"'), false);
  assert.equal(registration.includes('enctype="multipart/form-data"'), false);

  const settings = fs.readFileSync(path.join(repositoryRoot, 'views/settings.ejs'), 'utf8');
  assert.equal(settings.includes('profilePic'), false);
  assert.equal(settings.includes('removeProfilePic'), false);
  assert.equal(settings.includes('Profile Picture'), false);
  assert.equal(settings.includes('type="file"'), false);
  assert.equal(settings.includes('enctype="multipart/form-data"'), false);
  assert.ok(settings.includes(`src="${DEFAULT_PROFILE_IMAGE}"`));

  const routes = fs.readFileSync(path.join(repositoryRoot, 'routes/noteRoutes.js'), 'utf8');
  assert.equal(routes.includes("imageUpload('profilePic')"), false);
  assert.ok(routes.includes("imageUpload('picture')"));
  assert.ok(routes.includes('secureImageUpload'));
});
