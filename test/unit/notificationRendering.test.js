'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repositoryRoot = path.resolve(__dirname, '../..');
const { safeLocalUrl, safeImageUrl, safeProfileHref } = require('../../public/js/safeNavigation');
const ejs = require('ejs');

const XSS_TEXT = '<img src=x onerror="alert(1)"><script>alert(1)</script>';
const XSS_ATTRIBUTE = '" autofocus onfocus="alert(1)';
const VALID_OBJECT_ID = '0123456789abcdef01234567';
const OTHER_OBJECT_ID = '0123456789abcdef01234568';

function findChild(element, predicate) {
  if (predicate(element)) return element;
  for (const child of element.children || []) {
    const found = findChild(child, predicate);
    if (found) return found;
  }
  return null;
}

function findChildren(element, predicate, found = []) {
  if (predicate(element)) found.push(element);
  for (const child of element.children || []) findChildren(child, predicate, found);
  return found;
}

class FakeElement {
  constructor(tagName = '') {
    this.tagName = tagName;
    this.children = [];
    this.className = '';
    this.dataset = {};
    this.textContent = '';
    this.href = '';
    this.src = '';
    this.alt = '';
    this.listeners = {};
    this.parentNode = null;
    this.classList = {
      add() {},
      remove() {},
      toggle() { return false; },
      contains() { return false; }
    };
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild(child) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, ref) {
    if (child.parentNode) child.remove();
    const index = ref ? this.children.indexOf(ref) : -1;
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }

  replaceChildren(...nodes) {
    this.children = [];
    for (const node of nodes) {
      if (node && node.tagName === '#fragment') {
        for (const child of [...node.children]) this.appendChild(child);
      } else {
        this.appendChild(node);
      }
    }
  }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }

  querySelector(selector) {
    if (selector === '.notification-empty') return findChild(this, el => el.className.split(/\s+/).includes('notification-empty'));
    if (selector === '.comment-list') return findChild(this, el => el.className.split(/\s+/).includes('comment-list'));
    if (selector === '[data-empty-comments]') return findChild(this, el => el.dataset.emptyComments !== undefined);
    if (selector === '.message-text') return findChild(this, el => el.className.split(/\s+/).includes('message-text'));
    return null;
  }

  querySelectorAll(selector) {
    if (selector === '[data-notification-id]') return findChildren(this, el => el.dataset.notificationId !== undefined);
    if (selector === '[data-comments]') return findChildren(this, el => el.dataset.comments !== undefined);
    return [];
  }

  addEventListener(type, handler) {
    this.listeners[type] = handler;
  }

  setAttribute(name, value) {
    this[name] = value;
  }

  closest(selector) {
    if (selector === '[data-notification-id]' && this.dataset.notificationId !== undefined) return this;
    return null;
  }

  set innerHTML(_value) {
    throw new Error('innerHTML must not be used for notification/comment rendering');
  }

  get innerHTML() {
    throw new Error('innerHTML must not be read');
  }

  get firstChild() {
    return this.children[0] || null;
  }
}

function renderAppWithNotifications() {
  const list = new FakeElement('div');
  list.className = 'notification-list';
  const comments = new FakeElement('div');
  comments.className = 'comment-list';
  const emptyComments = new FakeElement('p');
  emptyComments.dataset.emptyComments = '';
  comments.appendChild(emptyComments);
  const commentsSection = new FakeElement('section');
  commentsSection.dataset.comments = VALID_OBJECT_ID;
  commentsSection.appendChild(comments);

  const socketHandlers = {};
  const emitted = [];
  const socket = {
    on(event, handler) { socketHandlers[event] = handler; },
    emit(...args) { emitted.push(args); }
  };

  const document = {
    body: new FakeElement('body'),
    querySelector(selector) {
      if (selector === '[data-notification-list]') return list;
      if (selector === '[data-notification-dropdown]') return null;
      if (selector === '[data-notification-count]') return null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-comments]') return [commentsSection];
      return [];
    },
    createElement(tagName) { return new FakeElement(tagName); },
    createDocumentFragment() { return new FakeElement('#fragment'); }
  };

  const sandbox = {
    document,
    window: {},
    localStorage: { getItem() { return null; }, setItem() {} },
    io: () => socket,
    FormData: class {},
    fetch: async () => ({ url: '/' }),
    console
  };
  sandbox.window = sandbox;
  sandbox.window.AAUForumSafeNavigation = { safeLocalUrl, safeImageUrl, safeProfileHref };
  sandbox.window.location = { href: '' };
  sandbox.window.playDing = () => {};

  vm.runInNewContext(fs.readFileSync(path.join(repositoryRoot, 'public/js/app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return { list, comments, socketHandlers, emitted };
}

function renderedNotificationSnapshot(element) {
  return {
    className: element.className,
    text: element.children[0]?.textContent,
    timestamp: element.children[1]?.textContent,
    link: element.href,
    id: element.dataset.notificationId,
    injectedChildren: element.children.length
  };
}

test('renderNotifications builds safe DOM; malicious text, ids, timestamps, links, and attributes stay inert', () => {
  const { list, socketHandlers } = renderAppWithNotifications();
  const malicious = {
    id: `${XSS_ATTRIBUTE} ${XSS_TEXT}`,
    text: XSS_TEXT,
    createdAt: XSS_TEXT,
    link: 'javascript:alert(1)',
    // Extra attribute-shaped fields must not influence markup.
    class: XSS_ATTRIBUTE,
    onclick: XSS_TEXT
  };

  socketHandlers['notifications:init']({ notifications: [malicious], count: 1 });

  assert.equal(list.children.length, 1);
  const anchor = list.children[0];
  assert.equal(anchor.className, 'notification-item');
  assert.equal(anchor.dataset.notificationId, String(malicious.id));
  assert.equal(anchor.children[0].textContent, XSS_TEXT);
  assert.equal(anchor.children[0].children.length, 0);
  assert.equal(anchor.children[1].textContent, ''); // invalid malicious timestamp
  assert.equal(anchor.children[1].children.length, 0);
  assert.equal(anchor.href, '#'); // javascript: rejected
  assert.equal(anchor.href.includes('javascript'), false);
  assert.equal(anchor.children[0].textContent.includes('<'), true); // displayed literally
  assert.equal(renderedNotificationSnapshot(anchor).injectedChildren, 2); // only span + small
});

test('renderNotifications rejects external and protocol-relative links but preserves legitimate internal links and ordering', () => {
  const { list, socketHandlers } = renderAppWithNotifications();
  socketHandlers['notifications:init']({
    notifications: [
      { id: '1', text: 'one', createdAt: new Date(0), link: '/post/one' },
      { id: '2', text: 'two', createdAt: new Date(0), link: 'https://evil.example' },
      { id: '3', text: 'three', createdAt: new Date(0), link: '//evil.example' },
      { id: '4', text: 'four', createdAt: new Date(0), link: 'data:text/html,<script>x</script>' },
      { id: '5', text: 'five', createdAt: new Date(0), link: '#' },
      { id: '6', text: 'six', createdAt: new Date(0), link: null }
    ],
    count: 6
  });

  const links = list.children.map(child => child.href);
  assert.deepEqual(links, ['/post/one', '#', '#', '#', '#', '#']);
  assert.deepEqual(list.children.map(child => child.children[0].textContent), ['one', 'two', 'three', 'four', 'five', 'six']);
  assert.deepEqual(list.children.map(child => child.dataset.notificationId), ['1', '2', '3', '4', '5', '6']);
});

test('renderNotifications shows safe empty state and preserves notifications:remove event handling', () => {
  const { list, socketHandlers, emitted } = renderAppWithNotifications();
  socketHandlers['notifications:init']({ notifications: [], count: 0 });
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].className, 'muted notification-empty');
  assert.equal(list.children[0].textContent, 'No notifications');

  socketHandlers['notifications:init']({ notifications: [{ id: XSS_TEXT, text: XSS_TEXT, createdAt: XSS_TEXT, link: XSS_TEXT }], count: 1 });
  const id = list.children[0].dataset.notificationId;
  list.listeners.click({ target: list.children[0] });
  assert.deepEqual(emitted.at(-1), ['notifications:remove', id]);
});

test('notification:new prepends safe DOM, inserts before existing items, removes empty state, and preserves ordering/events', () => {
  const { list, socketHandlers, emitted } = renderAppWithNotifications();
  socketHandlers['notifications:init']({ notifications: [{ id: 'old', text: 'old', createdAt: new Date(0), link: '/old' }], count: 1 });

  socketHandlers['notification:new']({
    id: XSS_ATTRIBUTE,
    text: XSS_TEXT,
    createdAt: XSS_TEXT,
    link: 'data:text/html,<script>alert(1)</script>',
    count: 2,
    extra: XSS_TEXT
  });

  assert.equal(list.children.length, 2);
  const first = list.children[0];
  assert.equal(first.className, 'notification-item');
  assert.equal(first.dataset.notificationId, XSS_ATTRIBUTE);
  assert.equal(first.children[0].textContent, XSS_TEXT);
  assert.equal(first.children[0].children.length, 0);
  assert.equal(first.children[1].textContent, '');
  assert.equal(first.href, '#');
  assert.equal(list.children[1].dataset.notificationId, 'old');

  list.listeners.click({ target: first });
  assert.deepEqual(emitted.at(-1), ['notifications:remove', XSS_ATTRIBUTE]);
});

test('notification:new accepts safe local links and rejects external/protocol-relative URLs', () => {
  const { list, socketHandlers } = renderAppWithNotifications();
  socketHandlers['notifications:init']({ notifications: [], count: 0 });
  socketHandlers['notification:new']({ id: 'safe', text: 'safe', createdAt: new Date(0), link: '/Events/1', count: 1 });
  socketHandlers['notification:new']({ id: 'external', text: 'external', createdAt: new Date(0), link: 'https://evil.example', count: 2 });
  socketHandlers['notification:new']({ id: 'protocol', text: 'protocol', createdAt: new Date(0), link: '//evil.example', count: 3 });
  socketHandlers['notification:new']({ id: 'hash', text: 'hash', createdAt: new Date(0), link: '#', count: 4 });

  assert.equal(list.children.find(child => child.dataset.notificationId === 'safe')?.href, '/Events/1');
  assert.equal(list.children.find(child => child.dataset.notificationId === 'external')?.href, '#');
  assert.equal(list.children.find(child => child.dataset.notificationId === 'protocol')?.href, '#');
  assert.equal(list.children.find(child => child.dataset.notificationId === 'hash')?.href, '#');
});

test('appendComment creates safe comment DOM; malicious text, usernames, ids, profile links, and image URLs are inert', () => {
  const { comments, socketHandlers } = renderAppWithNotifications();
  socketHandlers['comment:new']({
    itemId: VALID_OBJECT_ID,
    comment: {
      _id: `${XSS_ATTRIBUTE} ${XSS_TEXT}`,
      createdAt: XSS_TEXT,
      text: XSS_TEXT,
      user: {
        _id: `${XSS_ATTRIBUTE} ${XSS_TEXT}`,
        username: XSS_TEXT,
        profilePic: 'javascript:alert(1)'
      }
    }
  });

  const card = findChild(comments, el => el.className.split(/\s+/).includes('comment-card'));
  assert.ok(card);
  assert.equal(card.dataset.commentId, `${XSS_ATTRIBUTE} ${XSS_TEXT}`);
  assert.equal(card.children.length, 2);

  const profileLink = card.children[0];
  assert.equal(profileLink.tagName, 'a');
  assert.equal(profileLink.href, '#'); // invalid id cannot affect profile URL
  const image = profileLink.children[0];
  assert.equal(image.tagName, 'img');
  assert.equal(image.src, '/images/default.png'); // javascript: rejected
  assert.equal(image.alt, '');

  const body = card.children[1];
  const meta = body.children[0];
  const authorLink = meta.children[0];
  assert.equal(authorLink.href, '#');
  assert.equal(authorLink.children[0].textContent, XSS_TEXT); // username is text
  assert.equal(authorLink.children[0].children.length, 0);
  assert.equal(meta.children[1].textContent, ''); // malicious timestamp inert
  assert.equal(body.children[1].textContent, XSS_TEXT); // comment is text
  assert.equal(body.children[1].children.length, 0);
});

test('appendComment preserves legitimate comment content and always uses shared default profile image', () => {
  const { comments, socketHandlers } = renderAppWithNotifications();
  socketHandlers['comment:new']({
    itemId: VALID_OBJECT_ID,
    comment: {
      _id: VALID_OBJECT_ID,
      createdAt: new Date(0),
      text: '<b>hello</b>',
      user: {
        _id: OTHER_OBJECT_ID,
        username: 'Alice',
        profilePic: '/uploads/alice.png'
      }
    }
  });

  const card = findChild(comments, el => el.className.split(/\s+/).includes('comment-card'));
  assert.ok(card);
  assert.equal(card.dataset.commentId, VALID_OBJECT_ID);
  assert.equal(card.children[0].href, `/profile/${OTHER_OBJECT_ID}`);
  assert.equal(card.children[0].children[0].src, '/images/default.png');
  assert.equal(card.children[1].children[0].children[0].href, `/profile/${OTHER_OBJECT_ID}`);
  assert.equal(card.children[1].children[0].children[0].children[0].textContent, 'Alice');
  assert.equal(card.children[1].children[1].textContent, '<b>hello</b>'); // displayed literally
  assert.equal(card.children[1].children[1].children.length, 0);
});

test('server-rendered notifications escape malicious text and replace unsafe/external links with inert #', async () => {
  const rendered = await ejs.renderFile(path.join(repositoryRoot, 'views/partials/header.ejs'), {
    currentUser: null,
    notifications: [
      { id: XSS_ATTRIBUTE, text: XSS_TEXT, createdAt: new Date(0), link: 'javascript:alert(1)' },
      { id: 'external', text: 'External', createdAt: new Date(0), link: 'https://evil.example' },
      { id: 'protocol', text: 'Protocol', createdAt: new Date(0), link: '//evil.example' },
      { id: 'safe', text: 'Safe', createdAt: new Date(0), link: '/post/1' }
    ],
    notificationCount: 4,
    active: '',
    safeLocalUrl,
    safeImageUrl,
    safeProfileHref,
    formatDate: () => ''
  });

  assert.ok(rendered.includes('&lt;img src=x onerror=&#34;alert(1)&#34;&gt;&lt;script&gt;alert(1)&lt;/script&gt;') || rendered.includes('&lt;img'));
  assert.ok(rendered.includes('&lt;img'));
  assert.ok(rendered.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(rendered.includes('<script>alert(1)</script>'), false);
  assert.equal(rendered.includes('href="javascript:'), false);
  assert.equal(rendered.includes('href="https://evil.example"'), false);
  assert.equal(rendered.includes('href="//evil.example"'), false);
  assert.equal(rendered.includes('href="data:'), false);
  assert.ok(rendered.includes('href="#"'));
  assert.ok(rendered.includes('href="/post/1"'));
});
