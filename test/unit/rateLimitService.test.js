'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createRateLimiter,
  normalizeRateLimitKey,
  normalizeIp,
  defaultKeyGenerator,
  DEFAULT_LIMIT,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_KEYS
} = require('../../services/rateLimitService');

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    renderCalls: [],
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { this.headers[name] = value; return this; },
    render(view, locals) { this.renderCalls.push({ view, locals }); return this; }
  };
}

test('safe defaults and invalid configuration are handled', () => {
  assert.equal(DEFAULT_LIMIT, 100);
  assert.equal(DEFAULT_WINDOW_MS, 60 * 1000);
  assert.equal(DEFAULT_MAX_KEYS, 10000);

  const limiter = createRateLimiter();
  assert.equal(limiter.check('key').allowed, true);

  for (const options of [
    null,
    [],
    'x',
    { limit: 0 },
    { limit: -1 },
    { limit: 1.5 },
    { limit: Number.MAX_SAFE_INTEGER + 1 },
    { windowMs: 0 },
    { windowMs: -1 },
    { windowMs: 1.5 },
    { maxKeys: 0 },
    { maxKeys: -1 },
    { maxKeys: 1.5 },
    { keyGenerator: null },
    { keyNormalizer: null },
    { clock: null }
  ]) {
    assert.throws(() => createRateLimiter(options), TypeError);
  }
});

test('requests within configured limit succeed and exceeding limit returns HTTP 429 with Retry-After', () => {
  let now = 1000;
  const limiter = createRateLimiter({ limit: 2, windowMs: 1000, clock: () => now });

  const req = { ip: '127.0.0.1', headers: {} };
  const first = createResponse();
  const second = createResponse();
  const third = createResponse();
  let nextCalls = 0;

  limiter.middleware(req, first, () => { nextCalls += 1; });
  limiter.middleware(req, second, () => { nextCalls += 1; });
  limiter.middleware(req, third, () => { nextCalls += 1; });

  assert.equal(nextCalls, 2);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(third.statusCode, 429);
  assert.equal(third.headers['Retry-After'], '1');
  assert.deepEqual(third.renderCalls, [{ view: 'error', locals: { error: 'Too many requests. Please try again later.' } }]);
  assert.ok(!JSON.stringify(third.renderCalls).includes('127.0.0.1'));

  // Retry-After decreases correctly as the injected clock advances.
  const later = createResponse();
  now = 1500;
  limiter.middleware(req, later, () => { nextCalls += 1; });
  assert.equal(later.statusCode, 429);
  assert.equal(later.headers['Retry-After'], '1');
});

test('Retry-After is calculated from the remaining window and correct integer seconds', () => {
  let now = 0;
  const limiter = createRateLimiter({ limit: 1, windowMs: 5000, clock: () => now });

  assert.equal(limiter.check('k').allowed, true);
  now = 1000;
  const result = limiter.check('k');
  assert.equal(result.allowed, false);
  assert.equal(result.retryAfter, 4); // ceil(4000 / 1000)
  assert.equal(result.resetAt, 5000);
});

test('expired windows allow requests again', () => {
  let now = 1000;
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => now });

  assert.equal(limiter.check('key').allowed, true);
  assert.equal(limiter.check('key').allowed, false);
  now = 1999;
  assert.equal(limiter.check('key').allowed, false);
  now = 2000;
  assert.equal(limiter.check('key').allowed, true);
});

test('different keys are isolated', () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => 1000 });

  assert.equal(limiter.check('a').allowed, true);
  assert.equal(limiter.check('b').allowed, true);
  assert.equal(limiter.check('a').allowed, false);
  assert.equal(limiter.check('b').allowed, false);
  assert.equal(limiter.check('c').allowed, true);
});

test('key normalization prevents trivial key variations from bypassing limits', () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => 1000 });

  assert.equal(limiter.check(' user@example.com ').allowed, true);
  assert.equal(limiter.check('USER@EXAMPLE.COM').allowed, false);
  assert.equal(limiter.check('user@example.com').allowed, false);
  assert.equal(limiter.check('user@example.com ').allowed, false);
  assert.equal(limiter.check('user@example.com').allowed, false);
  assert.equal(limiter.check('user@example.com').allowed, false);

  assert.equal(normalizeRateLimitKey('  A   B  '), 'a b');
  assert.equal(normalizeRateLimitKey(''), 'unknown');
  assert.equal(normalizeRateLimitKey(null), 'unknown');
  assert.equal(normalizeRateLimitKey(undefined), 'unknown');
  assert.equal(normalizeRateLimitKey('unknown'), 'unknown');
});

test('malformed requests cannot bypass limits and key generation/normalization failures are safe', () => {
  let now = 1000;
  const limiter = createRateLimiter({
    limit: 1,
    windowMs: 1000,
    clock: () => now,
    keyGenerator: req => {
      if (req?.malformed) throw new Error('secret internal details');
      return req?.key ?? '';
    },
    keyNormalizer: key => {
      if (key === 'explode') throw new Error('secret');
      return key;
    }
  });

  const firstMalformed = createResponse();
  const secondMalformed = createResponse();
  limiter.middleware({ malformed: true }, firstMalformed, () => {});
  limiter.middleware({ malformed: true }, secondMalformed, () => {});
  assert.equal(firstMalformed.statusCode, 200);
  assert.equal(secondMalformed.statusCode, 429);

  const limiter2 = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => now, keyNormalizer: key => { if (key === 'explode') throw new Error('x'); return key; } });
  assert.equal(limiter2.check('explode').allowed, true);
  assert.equal(limiter2.check('explode').allowed, false);
});

test('client IP key generation does not trust arbitrary X-Forwarded-For', () => {
  const req = {
    ip: '127.0.0.1',
    socket: { remoteAddress: '10.0.0.1' },
    headers: { 'x-forwarded-for': '1.2.3.4', 'X-Forwarded-For': '5.6.7.8' }
  };
  assert.equal(defaultKeyGenerator(req), '127.0.0.1');
  assert.equal(defaultKeyGenerator({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': '1.2.3.4' } }), '10.0.0.1');
  assert.equal(defaultKeyGenerator({ headers: { 'x-forwarded-for': '1.2.3.4' } }), 'unknown');
  assert.equal(normalizeIp(' 127.0.0.1 '), '127.0.0.1');
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('[::1]'), '::1');
});

test('custom keyGenerator is supported and key is normalized', () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => 1000, keyGenerator: req => req.identifier });

  assert.equal(limiter.check === undefined, false);
  const first = createResponse();
  const second = createResponse();
  limiter.middleware({ identifier: ' USER@Example.COM ' }, first, () => {});
  limiter.middleware({ identifier: 'user@example.com' }, second, () => {});
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 429);
});

test('clock injection works', () => {
  let now = 12345;
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => now });

  assert.equal(limiter.check('key').resetAt, 13345);
  assert.equal(limiter.check('key').retryAfter, 1);
  now = 13345;
  assert.equal(limiter.check('key').allowed, true);
});

test('invalid clock values fail safely and never create entries', () => {
  const invalidClocks = [
    () => -1,
    () => -0.5,
    () => 0.5,
    () => 1.5,
    () => NaN,
    () => Infinity,
    () => -Infinity,
    () => Number.MAX_SAFE_INTEGER + 1,
    () => Number.MAX_VALUE,
    () => '1000',
    () => null,
    () => undefined,
    () => true,
    () => false,
    () => {},
    () => [],
    () => { throw new Error('secret clock details'); }
  ];

  for (const clock of invalidClocks) {
    const limiter = createRateLimiter({ limit: 1, windowMs: 1000, clock });
    const res = createResponse();
    let nextCalls = 0;

    limiter.middleware({ ip: '127.0.0.1' }, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers['Retry-After'], '1');
    assert.deepEqual(res.renderCalls, [{ view: 'error', locals: { error: 'Too many requests. Please try again later.' } }]);
    assert.ok(!JSON.stringify(res.renderCalls).includes('secret clock details'));
    assert.throws(() => limiter.check('key'));
  }
});

test('valid zero clock is accepted', () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, clock: () => 0 });
  assert.equal(limiter.check('key').resetAt, 1000);
});

test('clock arithmetic overflow is rejected safely', () => {
  const max = Number.MAX_SAFE_INTEGER;

  // now + windowMs === MAX_SAFE_INTEGER is safe.
  const safeBoundary = createRateLimiter({ limit: 1, windowMs: 1, clock: () => max - 1 });
  assert.equal(safeBoundary.check('key').resetAt, max);

  for (const [clock, windowMs] of [
    [() => max, 1],
    [() => max - 1, 2],
    [() => max, Number.MAX_SAFE_INTEGER],
    [() => 1, Number.MAX_SAFE_INTEGER] // resetAt = MAX_SAFE_INTEGER + 1
  ]) {
    const limiter = createRateLimiter({ limit: 1, windowMs, clock });
    const res = createResponse();
    let nextCalls = 0;

    limiter.middleware('key', res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers['Retry-After'], '1');
    assert.equal(limiter.size(), 0);
    assert.throws(() => limiter.check('key'));
  }
});

test('expired entries are cleaned up', () => {
  let now = 1000;
  const limiter = createRateLimiter({ limit: 100, windowMs: 1000, clock: () => now });

  limiter.check('a');
  limiter.check('b');
  assert.equal(limiter.size(), 2);

  now = 2000;
  assert.equal(limiter.size(), 0);
  assert.equal(limiter.check('c').allowed, true);
  assert.equal(limiter.size(), 1);
});

test('capacity is fail-closed; active counters are never evicted by key churn', () => {
  let now = 1000;
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, maxKeys: 2, clock: () => now });

  // 1-2. Two clients establish active counters.
  assert.equal(limiter.check('a').allowed, true);
  assert.equal(limiter.check('b').allowed, true);
  assert.equal(limiter.size(), 2);

  // 3. Third previously unseen key is rejected when capacity is full.
  const capacityRejected = limiter.check('c');
  assert.equal(capacityRejected.allowed, false);
  assert.equal(limiter.size(), 2);

  // 10. Capacity rejection produces a valid meaningful Retry-After (earliest active expiration).
  assert.equal(capacityRejected.retryAfter, 1);
  assert.equal(Number.isSafeInteger(capacityRejected.retryAfter), true);
  assert.ok(capacityRejected.retryAfter >= 1);

  // 4. Repeated additional distinct keys do not evict existing active entries.
  for (let i = 0; i < 100; i += 1) assert.equal(limiter.check(`churn-${i}`).allowed, false);
  assert.equal(limiter.size(), 2);
  assert.equal(limiter.check('unknown').allowed, false);

  // 5-6. Repeated unknown keys cannot regain quota; original active counters remain effective; Map stays bounded.
  assert.equal(limiter.check('a').allowed, false); // original 'a' is still limited
  assert.equal(limiter.check('b').allowed, false); // original 'b' is still limited
  assert.equal(limiter.check('c').allowed, false); // capacity rejection did not insert 'c'
  assert.equal(limiter.size(), 2);
  assert.ok(limiter.size() <= 2);

  // 7. Expired entries are removed normally and capacity becomes available again.
  now = 2000;
  assert.equal(limiter.size(), 0);
  assert.equal(limiter.check('c').allowed, true);
  assert.equal(limiter.size(), 1);

  limiter.reset();
  assert.equal(limiter.size(), 0);
});

test('capacity retry-after uses earliest active expiration without modifying existing counters', () => {
  let now = 1000;
  const limiter = createRateLimiter({ limit: 100, windowMs: 1000, maxKeys: 2, clock: () => now });

  limiter.check('a'); // resetAt 2000
  now = 1500;
  limiter.check('b'); // resetAt 2500
  const result = limiter.check('c');

  assert.equal(result.allowed, false);
  assert.equal(result.retryAfter, 1); // ceil((2000 - 1500) / 1000)
  assert.equal(result.resetAt, 2000);
  assert.equal(limiter.size(), 2);
  assert.equal(limiter.check('a').count, 2); // original active counter was not modified by capacity rejection
});

test('very long identifiers do not cause unbounded key storage', () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, maxKeys: 2, clock: () => 1000 });
  const veryLong = `user-${'x'.repeat(100000)}`;

  assert.equal(limiter.check(veryLong).allowed, true);
  assert.equal(limiter.check(veryLong).allowed, false);
  assert.equal(limiter.size(), 1);

  const otherLong = `user-${'y'.repeat(100000)}`;
  assert.equal(limiter.check(otherLong).allowed, true);
  assert.equal(limiter.size(), 2);
  assert.equal(limiter.check(`churn-${'z'.repeat(100000)}`).allowed, false);
  assert.equal(limiter.size(), 2);
});
