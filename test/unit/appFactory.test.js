'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createApp } = require('../../appFactory');

const repositoryRoot = path.resolve(__dirname, '../..');
const noOpSession = (req, res, next) => next();

test('createApp returns a configured Express application', () => {
  const app = createApp({ sessionMiddleware: noOpSession });

  assert.equal(typeof app, 'function');
  assert.equal(typeof app.use, 'function');
  assert.equal(typeof app.listen, 'function');
  assert.equal(app.get('view engine'), 'ejs');
  assert.equal(path.resolve(app.get('views')), path.resolve(path.join(repositoryRoot, 'views')));
  assert.equal(app.get('io'), null);
});

test('notification maps are independent for each application instance', () => {
  const first = createApp({ sessionMiddleware: noOpSession });
  const second = createApp({ sessionMiddleware: noOpSession });

  assert.ok(first.get('notificationCounts') instanceof Map);
  assert.ok(first.get('notifications') instanceof Map);
  assert.ok(second.get('notificationCounts') instanceof Map);
  assert.ok(second.get('notifications') instanceof Map);
  assert.notEqual(first.get('notificationCounts'), second.get('notificationCounts'));
  assert.notEqual(first.get('notifications'), second.get('notifications'));
});

test('explicit notification maps are preserved', () => {
  const notificationCounts = new Map([['user-1', 2]]);
  const notifications = new Map([['user-1', [{ id: 'notification-1' }]]]);
  const app = createApp({ sessionMiddleware: noOpSession, notificationCounts, notifications });

  assert.equal(app.get('notificationCounts'), notificationCounts);
  assert.equal(app.get('notifications'), notifications);
});

test('supplied session middleware is accepted and registered', () => {
  const app = createApp({ sessionMiddleware: noOpSession });

  assert.ok(app.router.stack.some(layer => layer.handle === noOpSession));
});

test('factory does not introduce an implicit production proxy-trust setting', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    const app = createApp({ sessionMiddleware: noOpSession });
    assert.equal(app.get('trust proxy'), false); // Express default; no application-level trust proxy is configured.
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test('session middleware is required', () => {
  assert.throws(() => createApp(), TypeError);
  assert.throws(() => createApp(), /sessionMiddleware must be a function/);
  assert.throws(() => createApp({}), TypeError);
  assert.throws(() => createApp({}), /sessionMiddleware must be a function/);
});

test('invalid session middleware values are rejected', () => {
  for (const sessionMiddleware of [null, undefined, false, true, 0, 1, '', 'middleware', {}, []]) {
    assert.throws(() => createApp({ sessionMiddleware }), TypeError);
    assert.throws(() => createApp({ sessionMiddleware }), /sessionMiddleware must be a function/);
  }
});

test('email OTP service injection validates requestOtp without constructing a provider', () => {
  for (const emailOtpService of [null, {}, [], { requestOtp: null }, { requestOtp: 'x' }, 'service']) {
    assert.throws(() => createApp({ sessionMiddleware: noOpSession, emailOtpService }), TypeError);
  }

  const emailOtpService = { async requestOtp() {} };
  const app = createApp({ sessionMiddleware: noOpSession, emailOtpService });
  assert.equal(app.get('emailOtpService'), emailOtpService);
});

test('factory construction does not start a server or require database configuration', () => {
  const app = createApp({ sessionMiddleware: noOpSession });

  assert.ok(app);
  assert.equal(app.get('io'), null);
  assert.equal(app.get('view engine'), 'ejs');
  assert.ok(app.get('notificationCounts') instanceof Map);
  assert.ok(app.get('notifications') instanceof Map);
});
