'use strict';

const { createHash } = require('node:crypto');
const { logSafeError } = require('./safeLogging');

const DEFAULT_LIMIT = 100;
const DEFAULT_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX_KEYS = 10000;
const UNKNOWN_KEY = 'unknown';
const RATE_LIMIT_MESSAGE = 'Too many requests. Please try again later.';

function isSafePositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isSafeNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function normalizeRateLimitKey(value) {
  if (value === null || value === undefined) return UNKNOWN_KEY;
  let text;
  try {
    text = typeof value === 'string' ? value : String(value);
  } catch {
    return UNKNOWN_KEY;
  }

  const normalized = text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

  return normalized.length > 0 ? normalized : UNKNOWN_KEY;
}

function normalizeIp(value) {
  let ip = normalizeRateLimitKey(value);
  if (ip === UNKNOWN_KEY) return UNKNOWN_KEY;

  // Canonicalize common textual IPv4-mapped IPv6 and bracketed IPv6 forms.
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(mapped)) ip = mapped;
  }
  return ip || UNKNOWN_KEY;
}

function defaultKeyGenerator(req) {
  const ip = req?.ip || req?.socket?.remoteAddress || req?.connection?.remoteAddress;
  return normalizeIp(ip);
}

function createRateLimiter(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Rate limiter options must be an object.');
  }

  const {
    limit = DEFAULT_LIMIT,
    windowMs = DEFAULT_WINDOW_MS,
    keyGenerator = defaultKeyGenerator,
    keyNormalizer = normalizeRateLimitKey,
    clock = Date.now,
    maxKeys = DEFAULT_MAX_KEYS
  } = options;

  if (!isSafePositiveInteger(limit)) throw new TypeError('limit must be a positive safe integer.');
  if (!isSafePositiveInteger(windowMs)) throw new TypeError('windowMs must be a positive safe integer.');
  if (!isSafePositiveInteger(maxKeys)) throw new TypeError('maxKeys must be a positive safe integer.');
  if (typeof keyGenerator !== 'function') throw new TypeError('keyGenerator must be a function.');
  if (typeof keyNormalizer !== 'function') throw new TypeError('keyNormalizer must be a function.');
  if (typeof clock !== 'function') throw new TypeError('clock must be a function.');

  // Only bounded SHA-256 digests are stored; raw attacker-controlled keys are not retained.
  const store = new Map();

  function nowMs() {
    const value = clock();
    if (!isSafeNonNegativeInteger(value)) throw new Error('Clock returned an invalid time.');
    return value;
  }

  function storageKeyFor(normalizedKey) {
    return createHash('sha256').update(normalizedKey, 'utf8').digest('hex');
  }

  function pruneExpired(now) {
    for (const [key, entry] of store) {
      if (now >= entry.resetAt) store.delete(key);
    }
  }

  function earliestActiveExpiration() {
    let earliest = Number.MAX_SAFE_INTEGER;
    for (const entry of store.values()) {
      if (entry.resetAt < earliest) earliest = entry.resetAt;
    }
    return earliest;
  }

  function retryAfterFor(resetAt, now) {
    return Math.max(1, Math.ceil((resetAt - now) / 1000));
  }

  function check(rawKey) {
    const now = nowMs();
    pruneExpired(now);

    // Fail early if resetAt would not be a safe integer; no entry can receive effectively infinite expiration.
    const resetAt = now + windowMs;
    if (!Number.isSafeInteger(resetAt) || resetAt <= now) {
      throw new Error('Rate-limit reset time overflow.');
    }

    let key;
    try {
      key = keyNormalizer(rawKey);
    } catch (error) {
      logSafeError('Rate-limit key normalization failed', error);
      key = UNKNOWN_KEY;
    }
    key = normalizeRateLimitKey(key);

    const storageKey = storageKeyFor(key);
    let entry = store.get(storageKey);

    // Existing active counters are never evicted or modified merely because new keys arrive.
    if (!entry) {
      // Fail closed for a previously unseen key when capacity is full; do not insert or mutate anything.
      if (store.size >= maxKeys) {
        const capacityResetAt = earliestActiveExpiration();
        return {
          allowed: false,
          retryAfter: retryAfterFor(capacityResetAt, now),
          remaining: 0,
          resetAt: capacityResetAt,
          count: 0,
          key
        };
      }
      entry = { count: 0, resetAt };
    }

    if (entry.count >= limit) {
      return {
        allowed: false,
        retryAfter: retryAfterFor(entry.resetAt, now),
        remaining: 0,
        resetAt: entry.resetAt,
        count: entry.count,
        key
      };
    }

    entry.count += 1;
    store.set(storageKey, entry);

    return {
      allowed: true,
      retryAfter: retryAfterFor(entry.resetAt, now),
      remaining: Math.max(0, limit - entry.count),
      resetAt: entry.resetAt,
      count: entry.count,
      key
    };
  }

  function getKey(req) {
    try {
      return keyGenerator(req);
    } catch (error) {
      logSafeError('Rate-limit key generation failed', error);
      return UNKNOWN_KEY;
    }
  }

  function reject(req, res, retryAfter, json) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429);
    if (json) return res.json({ ok: false, message: RATE_LIMIT_MESSAGE });
    return res.render('error', { error: RATE_LIMIT_MESSAGE });
  }

  function runMiddleware(req, res, next, json) {
    let result;
    try {
      result = check(getKey(req));
    } catch (error) {
      // Fail closed for rate-limiting internal errors without exposing details.
      logSafeError('Rate-limit check failed', error);
      return reject(req, res, 1, json);
    }

    if (!result.allowed) return reject(req, res, result.retryAfter, json);
    return next();
  }

  function middleware(req, res, next) { return runMiddleware(req, res, next, false); }
  function jsonMiddleware(req, res, next) { return runMiddleware(req, res, next, true); }

  function reset() {
    store.clear();
  }

  function size() {
    pruneExpired(nowMs());
    return store.size;
  }

  function cleanupExpired() {
    pruneExpired(nowMs());
  }

  return {
    middleware,
    jsonMiddleware,
    check,
    reset,
    size,
    cleanupExpired
  };
}

module.exports = {
  DEFAULT_LIMIT,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_KEYS,
  createRateLimiter,
  normalizeRateLimitKey,
  normalizeIp,
  defaultKeyGenerator
};
