'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMongoOtpStore } = require('../../services/mongoOtpStore');
const { hashOtp } = require('../../services/otpService');
const { OTPToken } = require('../../models/OTPToken');

const EMAIL = 'user@example.com';
const OTP = '123456';
const WRONG_OTP = '123457';
const SECRET = 'unit-test-secret';
const OTHER_SECRET = 'other-unit-test-secret';
const NOW = 1_000;
const LIFETIME_MS = 300_000;
const MAX_FAILED_ATTEMPTS = 3;

function makeHash(otp = OTP, secret = SECRET) {
  return hashOtp(otp, secret);
}

function makeToken(overrides = {}) {
  return {
    _id: 'token-1',
    emailNormalized: EMAIL,
    otpHash: makeHash(),
    expiresAt: new Date(NOW + LIFETIME_MS),
    failedAttempts: 0,
    ...overrides
  };
}

function createFakeModel(overrides = {}) {
  const model = {
    calls: { findOneAndUpdate: [], findOne: [], findOneAndDelete: [], updateOne: [], deleteOne: [] },
    async findOneAndUpdate(filter, update, options) {
      this.calls.findOneAndUpdate.push({ filter, update, options });
      return { _id: 'token-1', ...filter, ...update.$set };
    },
    async findOne(filter) {
      this.calls.findOne.push({ filter });
      return null;
    },
    async findOneAndDelete(filter) {
      this.calls.findOneAndDelete.push({ filter });
      return { _id: filter._id };
    },
    async updateOne(filter, update) {
      this.calls.updateOne.push({ filter, update });
      return { acknowledged: true, modifiedCount: 1 };
    },
    async deleteOne(filter) {
      this.calls.deleteOne.push({ filter });
      return { acknowledged: true, deletedCount: 1 };
    },
    ...overrides
  };
  return model;
}

function makeStore(model, overrides = {}) {
  return createMongoOtpStore({
    OTPToken: model,
    lifetimeMs: LIFETIME_MS,
    maxFailedAttempts: MAX_FAILED_ATTEMPTS,
    clock: () => NOW,
    ...overrides
  });
}

function cloneValue(value) {
  if (value instanceof Date) return new Date(value);
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  return value;
}

function cloneState(state) {
  const clone = { ...state };
  for (const key of Object.keys(clone)) clone[key] = cloneValue(clone[key]);
  return clone;
}

function bufferEquals(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && a.equals(b);
}

function valueEquals(a, b) {
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b)) return bufferEquals(a, b);
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  return a === b;
}

function timeValue(value) {
  return value instanceof Date ? value.getTime() : value;
}

function matchCondition(actual, condition) {
  if (
    condition &&
    typeof condition === 'object' &&
    !Array.isArray(condition) &&
    !(condition instanceof Date) &&
    !Buffer.isBuffer(condition)
  ) {
    if ('$gt' in condition) return timeValue(actual) > timeValue(condition.$gt);
    if ('$lt' in condition) return actual < condition.$lt;
    if ('$gte' in condition) return actual >= condition.$gte;
    if ('$lte' in condition) return actual <= condition.$lte;
    if ('$eq' in condition) return valueEquals(actual, condition.$eq);
  }
  return valueEquals(actual, condition);
}

function matchesFilter(state, filter) {
  if (state === null || typeof state !== 'object') return false;
  return Object.entries(filter).every(([field, condition]) =>
    Object.prototype.hasOwnProperty.call(state, field) && matchCondition(state[field], condition)
  );
}

function evalExpr(expr, doc) {
  if (expr === null) return null;
  if (expr instanceof Date) return new Date(expr);
  if (Buffer.isBuffer(expr)) return Buffer.from(expr);
  if (typeof expr === 'string') {
    if (expr.startsWith('$')) return doc[expr.slice(1)];
    return expr;
  }
  if (typeof expr !== 'object') return expr;
  if (Array.isArray(expr)) return expr.map(item => evalExpr(item, doc));
  if ('$add' in expr) return expr.$add.reduce((sum, item) => sum + evalExpr(item, doc), 0);
  if ('$ifNull' in expr) {
    const value = evalExpr(expr.$ifNull[0], doc);
    return value === null || value === undefined ? evalExpr(expr.$ifNull[1], doc) : value;
  }
  if ('$gte' in expr) {
    const [left, right] = expr.$gte.map(item => evalExpr(item, doc));
    return left >= right;
  }
  if ('$cond' in expr) {
    const cond = expr.$cond;
    if (Array.isArray(cond)) {
      return evalExpr(cond[0], doc) ? evalExpr(cond[1], doc) : evalExpr(cond[2], doc);
    }
    return evalExpr(cond.if, doc) ? evalExpr(cond.then, doc) : evalExpr(cond.else, doc);
  }
  return expr;
}

function applyUpdate(state, update) {
  const next = cloneState(state);
  const stages = Array.isArray(update) ? update : [update];
  for (const stage of stages) {
    if (stage && stage.$set) {
      for (const [field, expr] of Object.entries(stage.$set)) {
        // MongoDB evaluates all expressions in a $set stage against the document before the stage.
        next[field] = cloneValue(evalExpr(expr, state));
      }
    }
  }
  return next;
}

function createStatefulFakeModel(initialState, options = {}) {
  const model = {
    calls: { findOneAndUpdate: [], findOne: [], findOneAndDelete: [], updateOne: [], deleteOne: [] },
    state: cloneState(initialState),
    async findOne(filter) {
      this.calls.findOne.push({ filter });
      return matchesFilter(this.state, filter) ? cloneState(this.state) : null;
    },
    async findOneAndUpdate(filter, update, options) {
      this.calls.findOneAndUpdate.push({ filter, update, options });
      if (!matchesFilter(this.state, filter)) return null;
      this.state = applyUpdate(this.state, update);
      return cloneState(this.state);
    },
    async findOneAndDelete(filter) {
      this.calls.findOneAndDelete.push({ filter });
      if (!matchesFilter(this.state, filter)) return null;
      const deleted = cloneState(this.state);
      this.state = null;
      return deleted;
    },
    async updateOne(filter, update) {
      this.calls.updateOne.push({ filter, update });
      return { acknowledged: true, modifiedCount: 0 };
    },
    async deleteOne(filter) {
      this.calls.deleteOne.push({ filter });
      return { acknowledged: true, deletedCount: 0 };
    },
    ...options
  };
  return model;
}

test('createMongoOtpStore creates store with injected model and valid configuration', () => {
  const model = createFakeModel();
  const store = makeStore(model);
  assert.equal(typeof store.save, 'function');
  assert.equal(typeof store.verify, 'function');
  assert.equal(typeof store.invalidate, 'function');
});

test('createMongoOtpStore applies defaults', async () => {
  const model = createFakeModel();
  const store = createMongoOtpStore({ OTPToken: model, clock: () => NOW });
  await store.save(EMAIL, makeHash());
  const call = model.calls.findOneAndUpdate[0];
  assert.equal(call.options.upsert, true);
  assert.equal(call.update.$set.failedAttempts, 0);
  assert.equal(call.update.$set.expiresAt.toISOString(), new Date(NOW + 300_000).toISOString());
});

test('createMongoOtpStore requires injected OTPToken model', () => {
  for (const OTPToken of [undefined, null, false, true, 0, 1, '', 'model', [], {}, () => {}]) {
    assert.throws(() => createMongoOtpStore({ OTPToken }), TypeError);
  }
});

test('createMongoOtpStore rejects invalid options object', () => {
  for (const options of [null, undefined, 1, true, 'x', [], () => {}]) {
    assert.throws(() => createMongoOtpStore(options), TypeError);
  }
});

test('createMongoOtpStore rejects invalid lifetimeMs', () => {
  for (const lifetimeMs of [undefined, null, 0, -1, 1.5, NaN, Infinity, -Infinity, '1000', {}, [], true]) {
    assert.throws(() => createMongoOtpStore({ OTPToken: createFakeModel(), lifetimeMs }), TypeError);
  }
});

test('createMongoOtpStore rejects invalid maxFailedAttempts', () => {
  for (const maxFailedAttempts of [undefined, null, 0, -1, 1.5, NaN, Infinity, -Infinity, '3', {}, [], true]) {
    assert.throws(() => createMongoOtpStore({ OTPToken: createFakeModel(), maxFailedAttempts }), TypeError);
  }
});

test('createMongoOtpStore rejects invalid clock', () => {
  for (const clock of [undefined, null, 0, 'now', {}, [], true]) {
    assert.throws(() => createMongoOtpStore({ OTPToken: createFakeModel(), clock }), TypeError);
  }
});

test('save rejects invalid email keys before database operation', async () => {
  const model = createFakeModel();
  const store = makeStore(model);
  const hash = makeHash();

  for (const emailNormalized of [undefined, null, '', '   ', '\t', '\n', 0, 1, true, false, {}, [], Symbol('email')]) {
    await assert.rejects(() => store.save(emailNormalized, hash), TypeError);
  }

  assert.equal(model.calls.findOneAndUpdate.length, 0);
});

test('save rejects invalid hash types and lengths before database operation', async () => {
  const model = createFakeModel();
  const store = makeStore(model);
  const validHash = makeHash();
  const invalidHashes = [
    undefined,
    null,
    '',
    validHash.toString('hex'),
    Buffer.alloc(0),
    Buffer.alloc(31),
    Buffer.alloc(33),
    validHash.subarray(0, 31),
    Buffer.concat([validHash, Buffer.from([0])]),
    new Uint8Array(32),
    [],
    {},
    0,
    true
  ];

  for (const hash of invalidHashes) {
    await assert.rejects(() => store.save(EMAIL, hash), TypeError);
  }

  assert.equal(model.calls.findOneAndUpdate.length, 0);
});

test('save accepts valid 32-byte Buffer', async () => {
  const model = createFakeModel();
  const store = makeStore(model);
  const hash = makeHash();

  await store.save(EMAIL, hash);

  assert.equal(model.calls.findOneAndUpdate.length, 1);
  assert.ok(Buffer.isBuffer(model.calls.findOneAndUpdate[0].update.$set.otpHash));
  assert.equal(model.calls.findOneAndUpdate[0].update.$set.otpHash.length, 32);
});

test('save rejects invalid clock results before database operation', async () => {
  const model = createFakeModel();
  const hash = makeHash();

  for (const value of [undefined, null, -1, 1.5, NaN, Infinity, -Infinity, '1000', {}, [], true]) {
    const store = makeStore(model, { clock: () => value });
    await assert.rejects(() => store.save(EMAIL, hash), TypeError);
  }

  assert.equal(model.calls.findOneAndUpdate.length, 0);
});

test('save rejects clock function that throws before database operation', async () => {
  const model = createFakeModel();
  const store = makeStore(model, { clock: () => { throw new Error('clock failed'); } });
  await assert.rejects(() => store.save(EMAIL, makeHash()), /clock failed/);
  assert.equal(model.calls.findOneAndUpdate.length, 0);
});

test('save calculates expiration timestamp', async () => {
  const model = createFakeModel();
  const store = makeStore(model, { lifetimeMs: 1234 });
  await store.save(EMAIL, makeHash());
  const set = model.calls.findOneAndUpdate[0].update.$set;
  assert.equal(set.expiresAt.getTime(), NOW + 1234);
  assert.equal(set.expiresAt.toISOString(), new Date(NOW + 1234).toISOString());
});

test('save rejects expiration timestamp overflow before database operation', async () => {
  const model = createFakeModel();
  const store = makeStore(model, { lifetimeMs: 1, clock: () => Number.MAX_SAFE_INTEGER });
  await assert.rejects(() => store.save(EMAIL, makeHash()), TypeError);
  assert.equal(model.calls.findOneAndUpdate.length, 0);
});

test('save rejects safe-integer expiration that cannot be represented as a Date', async () => {
  const model = createFakeModel();
  const store = makeStore(model, { lifetimeMs: 1, clock: () => Number.MAX_SAFE_INTEGER - 1 });
  await assert.rejects(() => store.save(EMAIL, makeHash()), TypeError);
  assert.equal(model.calls.findOneAndUpdate.length, 0);
});

test('save uses atomic upsert keyed by normalized email', async () => {
  const model = createFakeModel();
  const store = makeStore(model);
  await store.save('  USER@Example.COM  ', makeHash());

  const call = model.calls.findOneAndUpdate[0];
  assert.deepEqual(call.filter, { emailNormalized: 'user@example.com' });
  assert.equal(call.options.upsert, true);
  assert.equal(call.options.runValidators, true);
  assert.equal(call.update.$set.failedAttempts, 0);
  assert.ok(!('otp' in call.update.$set));
  assert.ok(!('rawOtp' in call.update.$set));
  assert.ok(!('secret' in call.update.$set));
});

test('save replaces existing OTP and resets failed attempts', async () => {
  const model = createFakeModel();
  const store = makeStore(model);
  await store.save(EMAIL, makeHash(OTP));
  await store.save(EMAIL, makeHash('222222'));

  assert.equal(model.calls.findOneAndUpdate.length, 2);
  assert.deepEqual(model.calls.findOneAndUpdate[1].filter, { emailNormalized: EMAIL });
  assert.equal(model.calls.findOneAndUpdate[1].update.$set.failedAttempts, 0);
  assert.notEqual(
    model.calls.findOneAndUpdate[0].update.$set.otpHash.toString('hex'),
    model.calls.findOneAndUpdate[1].update.$set.otpHash.toString('hex')
  );
});

test('save propagates database errors', async () => {
  const model = createFakeModel({
    async findOneAndUpdate() { throw new Error('database save failed'); }
  });
  const store = makeStore(model);
  await assert.rejects(() => store.save(EMAIL, makeHash()), /database save failed/);
});

test('verify rejects invalid email keys without database access', async () => {
  const model = createFakeModel();
  const store = makeStore(model);

  for (const emailNormalized of [undefined, null, '', '   ', '\t', '\n', 0, 1, true, false, {}, [], Symbol('email')]) {
    assert.equal(await store.verify(emailNormalized, OTP, SECRET), false);
  }

  assert.equal(model.calls.findOne.length, 0);
});

test('verify rejects invalid clock result', async () => {
  const model = createFakeModel({ async findOne() { return makeToken(); } });
  const store = makeStore(model, { clock: () => -1 });
  assert.equal(await store.verify(EMAIL, OTP, SECRET), false);
  assert.equal(model.calls.findOne.length, 0);
});

test('verify rejects clock values producing invalid Date before database access', async () => {
  const invalidModel = createFakeModel();
  const invalidStore = makeStore(invalidModel, { clock: () => 8_640_000_000_000_001 });

  assert.equal(await invalidStore.verify(EMAIL, OTP, SECRET), false);
  assert.equal(invalidModel.calls.findOne.length, 0);
  assert.equal(invalidModel.calls.findOneAndUpdate.length, 0);
  assert.equal(invalidModel.calls.findOneAndDelete.length, 0);
  assert.equal(invalidModel.calls.updateOne.length, 0);
  assert.equal(invalidModel.calls.deleteOne.length, 0);

  // Existing valid-clock behavior remains unchanged.
  const validModel = createFakeModel({ async findOne() { return makeToken(); } });
  const validStore = makeStore(validModel, { clock: () => NOW });
  assert.equal(await validStore.verify(EMAIL, OTP, SECRET), true);
  assert.equal(validModel.calls.findOneAndDelete.length, 1);
});

test('verify reads only active non-expired token with attempts below maximum', async () => {
  const model = createFakeModel({ async findOne(filter) { model.calls.findOne.push({ filter }); return makeToken(); } });
  const store = makeStore(model);
  assert.equal(await store.verify(EMAIL, OTP, SECRET), true);

  assert.deepEqual(model.calls.findOne[0].filter, {
    emailNormalized: EMAIL,
    expiresAt: { $gt: new Date(NOW) },
    failedAttempts: { $lt: MAX_FAILED_ATTEMPTS }
  });
});

test('correct OTP uses verifyOtp and atomic findOneAndDelete', async () => {
  const token = makeToken();
  const model = createFakeModel({ async findOne() { return token; } });
  const store = makeStore(model);
  assert.equal(await store.verify(EMAIL, OTP, SECRET), true);

  const filter = model.calls.findOneAndDelete[0].filter;
  assert.equal(filter._id, token._id);
  assert.ok(filter.otpHash.equals(token.otpHash));
  assert.deepEqual(filter.expiresAt, { $gt: new Date(NOW) });
  assert.deepEqual(filter.failedAttempts, { $lt: MAX_FAILED_ATTEMPTS });
  assert.equal(model.calls.updateOne.length, 0);
});

test('successful verification uses actual Mongoose document _id in atomic filter', async () => {
  const token = new OTPToken({
    emailNormalized: EMAIL,
    otpHash: makeHash(),
    expiresAt: new Date(NOW + LIFETIME_MS),
    failedAttempts: 0
  });
  const model = createFakeModel({ async findOne() { return token; } });
  const store = makeStore(model);

  assert.equal(await store.verify(EMAIL, OTP, SECRET), true);

  const filter = model.calls.findOneAndDelete[0].filter;
  assert.equal(filter._id, token._id);
  assert.ok(filter._id);
  assert.ok(filter.otpHash.equals(token.otpHash));
  assert.deepEqual(filter.expiresAt, { $gt: new Date(NOW) });
  assert.deepEqual(filter.failedAttempts, { $lt: MAX_FAILED_ATTEMPTS });
});

test('atomic deletion filter includes exact stored hash read during verification', async () => {
  const hash = makeHash(OTP, OTHER_SECRET);
  const token = makeToken({ otpHash: hash });
  const model = createFakeModel({ async findOne() { return token; } });
  const store = makeStore(model);
  assert.equal(await store.verify(EMAIL, OTP, OTHER_SECRET), true);
  assert.ok(model.calls.findOneAndDelete[0].filter.otpHash.equals(hash));
});

test('incorrect OTP uses one atomic findOneAndUpdate with safe filter', async () => {
  const token = makeToken();
  const model = createFakeModel({ async findOne() { return token; } });
  const store = makeStore(model);
  assert.equal(await store.verify(EMAIL, WRONG_OTP, SECRET), false);

  assert.equal(model.calls.findOneAndUpdate.length, 1);
  assert.equal(model.calls.updateOne.length, 0);
  assert.equal(model.calls.deleteOne.length, 0);
  assert.equal(model.calls.findOneAndDelete.length, 0);

  const call = model.calls.findOneAndUpdate[0];
  assert.equal(call.filter._id, token._id);
  assert.ok(call.filter.otpHash.equals(token.otpHash));
  assert.deepEqual(call.filter.expiresAt, { $gt: new Date(NOW) });
  assert.deepEqual(call.filter.failedAttempts, { $lt: MAX_FAILED_ATTEMPTS });
  assert.ok(Array.isArray(call.update));
  assert.equal(call.update.length, 1);
  assert.ok(call.update[0].$set);
  assert.equal(call.options.updatePipeline, true);
});

test('malformed OTP counts as failed attempt on active token', async () => {
  const token = makeToken();
  const model = createFakeModel({ async findOne() { return token; } });
  const store = makeStore(model);

  for (const otp of ['', '12345', '1234567', '12345a', '123456 ', ' 123456', '123456\n', 123456, null, undefined, {}, [], true, Symbol('123456')]) {
    const callsBefore = model.calls.findOneAndUpdate.length;
    assert.equal(await store.verify(EMAIL, otp, SECRET), false);
    assert.equal(model.calls.findOneAndUpdate.length, callsBefore + 1);
  }
});

test('invalid secret rejects OTP and counts failed attempt', async () => {
  const token = makeToken();
  const model = createFakeModel({ async findOne() { return token; } });
  const store = makeStore(model);

  assert.equal(await store.verify(EMAIL, OTP, OTHER_SECRET), false);
  assert.equal(await store.verify(EMAIL, OTP, ''), false);
  assert.equal(await store.verify(EMAIL, OTP, undefined), false);
  assert.equal(model.calls.findOneAndUpdate.length, 3);
});

test('failed attempts increment correctly below maximum and preserve expiration', async () => {
  const model = createStatefulFakeModel(makeToken(), { maxFailedAttempts: 3 });
  const store = makeStore(model, { maxFailedAttempts: 3 });
  const originalExpiration = model.state.expiresAt.getTime();

  assert.equal(await store.verify(EMAIL, WRONG_OTP, SECRET), false);

  assert.equal(model.calls.findOneAndUpdate.length, 1);
  assert.equal(model.calls.updateOne.length, 0);
  assert.equal(model.calls.deleteOne.length, 0);
  assert.equal(model.calls.findOneAndDelete.length, 0);
  assert.equal(model.state.failedAttempts, 1);
  assert.equal(model.state.expiresAt.getTime(), originalExpiration);
});

test('maximum failed attempts atomically makes token inactive by setting expiresAt to nowDate', async () => {
  const model = createStatefulFakeModel(makeToken({ failedAttempts: 1 }), { maxFailedAttempts: 2 });
  const store = makeStore(model, { maxFailedAttempts: 2 });

  assert.equal(await store.verify(EMAIL, WRONG_OTP, SECRET), false);

  assert.equal(model.calls.findOneAndUpdate.length, 1);
  assert.equal(model.calls.updateOne.length, 0);
  assert.equal(model.calls.deleteOne.length, 0);
  assert.equal(model.state.failedAttempts, 2);
  assert.equal(model.state.expiresAt.getTime(), NOW);
  assert.ok(model.state.expiresAt.getTime() <= NOW);

  // expiresAt is no longer > now, so subsequent reads reject the token.
  assert.equal(await model.findOne({
    emailNormalized: EMAIL,
    expiresAt: { $gt: new Date(NOW) },
    failedAttempts: { $lt: 2 }
  }), null);
});

test('failed attempt against old OTP cannot modify replacement token', async () => {
  const oldHash = makeHash(OTP);
  const replacementHash = makeHash('222222');
  const oldToken = makeToken({ otpHash: oldHash, _id: 'same-token-id' });
  const replacement = makeToken({
    otpHash: replacementHash,
    _id: 'same-token-id',
    expiresAt: new Date(NOW + LIFETIME_MS * 2),
    failedAttempts: 0
  });
  const model = createStatefulFakeModel(oldToken);
  const originalFindOne = model.findOne;
  model.findOne = async filter => {
    const snapshot = await originalFindOne.call(model, filter);
    // Replacement occurs after the stale snapshot is read, before the atomic update.
    model.state = cloneState(replacement);
    return snapshot;
  };
  const store = makeStore(model);

  assert.equal(await store.verify(EMAIL, WRONG_OTP, SECRET), false);

  const filter = model.calls.findOneAndUpdate[0].filter;
  assert.equal(filter._id, 'same-token-id');
  assert.ok(filter.otpHash.equals(oldHash));
  assert.ok(!filter.otpHash.equals(replacementHash));
  assert.deepEqual(model.state, replacement);
  assert.equal(model.state.failedAttempts, 0);
  assert.equal(model.state.expiresAt.getTime(), replacement.expiresAt.getTime());
});

test('replacement during verification prevents consuming stale token', async () => {
  const oldToken = makeToken({ otpHash: makeHash(OTP), _id: 'old-token' });
  const model = createFakeModel({
    async findOne() { return oldToken; },
    async findOneAndDelete(filter) {
      model.calls.findOneAndDelete.push({ filter });
      // Simulate replacement with different hash/_id before delete.
      return null;
    }
  });
  const store = makeStore(model);
  assert.equal(await store.verify(EMAIL, OTP, SECRET), false);
  assert.equal(model.calls.findOneAndDelete[0].filter._id, 'old-token');
});

test('expired token is rejected', async () => {
  const token = makeToken({ expiresAt: new Date(NOW) });
  const model = createFakeModel({ async findOne() { return null; } });
  const store = makeStore(model);
  assert.equal(await store.verify(EMAIL, OTP, SECRET), false);
  assert.equal(model.calls.updateOne.length, 0);
  assert.equal(token.expiresAt.getTime(), NOW);
});

test('missing token is rejected', async () => {
  const model = createFakeModel({ async findOne() { return null; } });
  const store = makeStore(model);
  assert.equal(await store.verify(EMAIL, OTP, SECRET), false);
  assert.equal(model.calls.findOneAndDelete.length, 0);
  assert.equal(model.calls.updateOne.length, 0);
});

test('token at maximum failed attempts is not read', async () => {
  const model = createFakeModel();
  const store = makeStore(model, { maxFailedAttempts: 3 });
  assert.equal(await store.verify(EMAIL, OTP, SECRET), false);
  assert.deepEqual(model.calls.findOne[0].filter.failedAttempts, { $lt: 3 });
});

test('invalid stored hash is rejected without incrementing failed attempts', async () => {
  for (const otpHash of [Buffer.alloc(0), Buffer.alloc(31), Buffer.alloc(33), 'not-a-buffer']) {
    const model = createFakeModel({ async findOne() { return makeToken({ otpHash }); } });
    const store = makeStore(model);
    assert.equal(await store.verify(EMAIL, OTP, SECRET), false);
    assert.equal(model.calls.findOneAndUpdate.length, 0);
    assert.equal(model.calls.findOneAndDelete.length, 0);
  }
});

test('concurrent incorrect attempts cannot exceed maximum or leave token active', async () => {
  const maxFailedAttempts = 3;
  const model = createStatefulFakeModel(makeToken(), { maxFailedAttempts });
  const store = makeStore(model, { maxFailedAttempts });

  const results = await Promise.all(
    Array.from({ length: 10 }, () => store.verify(EMAIL, WRONG_OTP, SECRET))
  );

  assert.ok(results.every(value => value === false));
  assert.equal(model.state.failedAttempts, maxFailedAttempts);
  assert.ok(model.state.failedAttempts <= maxFailedAttempts);
  assert.equal(model.state.expiresAt.getTime(), NOW);
  assert.ok(model.state.expiresAt.getTime() <= NOW);
  assert.equal(model.calls.updateOne.length, 0);
  assert.equal(model.calls.deleteOne.length, 0);
  assert.equal(model.calls.findOneAndDelete.length, 0);

  const active = await model.findOne({
    emailNormalized: EMAIL,
    expiresAt: { $gt: new Date(NOW) },
    failedAttempts: { $lt: maxFailedAttempts }
  });
  assert.equal(active, null);
});

test('concurrent successful verification consumes token exactly once', async () => {
  const model = createStatefulFakeModel(makeToken());
  const store = makeStore(model);

  const results = await Promise.all([
    store.verify(EMAIL, OTP, SECRET),
    store.verify(EMAIL, OTP, SECRET)
  ]);

  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(results.filter(value => value === false).length, 1);
  assert.equal(model.calls.findOneAndDelete.length, 2);
  assert.equal(model.state, null);
  assert.equal(await model.findOne({ emailNormalized: EMAIL }), null);
});

test('database errors propagate for read, consume, increment and invalidation operations', async () => {
  const readModel = createFakeModel({ async findOne() { throw new Error('read failed'); } });
  await assert.rejects(() => makeStore(readModel).verify(EMAIL, OTP, SECRET), /read failed/);

  const consumeModel = createFakeModel({
    async findOne() { return makeToken(); },
    async findOneAndDelete() { throw new Error('consume failed'); }
  });
  await assert.rejects(() => makeStore(consumeModel).verify(EMAIL, OTP, SECRET), /consume failed/);

  const incrementModel = createFakeModel({
    async findOne() { return makeToken(); },
    async findOneAndUpdate() { throw new Error('increment failed'); }
  });
  await assert.rejects(() => makeStore(incrementModel).verify(EMAIL, WRONG_OTP, SECRET), /increment failed/);

  const invalidationModel = createFakeModel({
    async findOne() { return makeToken(); },
    async findOneAndUpdate() { throw new Error('invalidation failed'); }
  });
  await assert.rejects(() => makeStore(invalidationModel, { maxFailedAttempts: 1 }).verify(EMAIL, WRONG_OTP, SECRET), /invalidation failed/);
});

test('invalidate validates key and removes matching token', async () => {
  const model = createFakeModel();
  const store = makeStore(model);
  await store.invalidate('  USER@Example.COM  ');
  assert.deepEqual(model.calls.deleteOne[0].filter, { emailNormalized: 'user@example.com' });
});

test('invalidate is safe for invalid keys and repeated calls', async () => {
  const model = createFakeModel();
  const store = makeStore(model);

  for (const key of [undefined, null, '', '   ', '\t', '\n', 0, 1, true, false, {}, [], Symbol('email')]) {
    await assert.doesNotThrow(() => store.invalidate(key));
  }
  assert.equal(model.calls.deleteOne.length, 0);

  await store.invalidate(EMAIL);
  await store.invalidate(EMAIL);
  assert.equal(model.calls.deleteOne.length, 2);
});

test('invalidate propagates database errors', async () => {
  const model = createFakeModel({ async deleteOne() { throw new Error('delete failed'); } });
  await assert.rejects(() => makeStore(model).invalidate(EMAIL), /delete failed/);
});

test('store does not expose stored hash through public result', async () => {
  const token = makeToken();
  const model = createFakeModel({ async findOne() { return token; } });
  const result = await makeStore(model).verify(EMAIL, OTP, SECRET);
  assert.equal(typeof result, 'boolean');
});
