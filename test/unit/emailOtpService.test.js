'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createEmailOtpService, EmailOtpServiceError } = require('../../services/emailOtpService');
const { hashOtp } = require('../../services/otpService');

const OTP = '123456';
const SECRET = 'unit-test-secret';
const EMAIL = 'user@example.com';
const DEFAULT_SUBJECT = 'Your AAU-Forum login code';

function validConfiguration(overrides = {}) {
  return {
    otpStore: { async save() {} },
    emailDelivery: { async sendEmail() {} },
    otpSecret: SECRET,
    ...overrides
  };
}

function assertServiceError(error, code) {
  assert.ok(error instanceof EmailOtpServiceError);
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'EmailOtpServiceError');
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  assert.ok(error.message.length > 0);
  assert.equal(error.cause, undefined);
  assert.ok(!('originalError' in error));
  assert.ok(!('providerError' in error));
}

function makeHarness(overrides = {}) {
  const saveCalls = [];
  const sendCalls = [];
  const generatorCalls = [];
  const hashCalls = [];

  const otpStore = {
    saveCalls,
    invalidateCalls: 0,
    async save(key, hash) {
      saveCalls.push({ key, hash });
    },
    async invalidate() {
      this.invalidateCalls += 1;
    }
  };

  const emailDelivery = {
    sendCalls,
    async sendEmail(message) {
      sendCalls.push(message);
    }
  };

  const service = createEmailOtpService({
    otpStore,
    emailDelivery,
    otpSecret: SECRET,
    generateOtp() {
      generatorCalls.push(arguments.length);
      return OTP;
    },
    ...overrides,
    otpStore: overrides.otpStore || otpStore,
    emailDelivery: overrides.emailDelivery || emailDelivery
  });

  return { service, otpStore, emailDelivery, saveCalls, sendCalls, generatorCalls, hashCalls };
}

test('valid configuration creates service exposing requestOtp', () => {
  const service = createEmailOtpService(validConfiguration());

  assert.equal(typeof service.requestOtp, 'function');
  assert.deepEqual(Object.keys(service), ['requestOtp']);
});

test('uses existing OTP service by default', async () => {
  const otpStore = { calls: [], async save(key, hash) { this.calls.push({ key, hash }); } };
  const emailDelivery = { calls: [], async sendEmail(message) { this.calls.push(message); } };
  const service = createEmailOtpService({
    otpStore,
    emailDelivery,
    otpSecret: SECRET
  });

  await service.requestOtp(EMAIL);

  assert.equal(otpStore.calls.length, 1);
  assert.equal(emailDelivery.calls.length, 1);
  assert.match(otpStore.calls[0].hash.length.toString(), /^32$/);
  assert.ok(Buffer.isBuffer(otpStore.calls[0].hash));
});

test('missing, null, or invalid options are rejected', () => {
  for (const options of [undefined, null, true, false, 0, 1, 'x', [], () => {}]) {
    assert.throws(() => createEmailOtpService(options), error => {
      assertServiceError(error, 'INVALID_CONFIGURATION');
      return true;
    });
  }
});

test('missing or invalid otpStore.save is rejected', () => {
  for (const otpStore of [undefined, null, true, false, 0, 1, 'x', [], () => {}, {}, { save: null }, { save: true }, { save: 'save' }]) {
    assert.throws(() => createEmailOtpService(validConfiguration({ otpStore })), error => {
      assertServiceError(error, 'INVALID_CONFIGURATION');
      return true;
    });
  }
});

test('missing or invalid emailDelivery.sendEmail is rejected', () => {
  for (const emailDelivery of [undefined, null, true, false, 0, 1, 'x', [], () => {}, {}, { sendEmail: null }, { sendEmail: true }, { sendEmail: 'send' }]) {
    assert.throws(() => createEmailOtpService(validConfiguration({ emailDelivery })), error => {
      assertServiceError(error, 'INVALID_CONFIGURATION');
      return true;
    });
  }
});

test('missing or invalid otpSecret is rejected', () => {
  for (const otpSecret of [undefined, null, true, false, 0, 1, '', '   ', [], {}]) {
    assert.throws(() => createEmailOtpService(validConfiguration({ otpSecret })), error => {
      assertServiceError(error, 'INVALID_CONFIGURATION');
      return true;
    });
  }
});

test('otpSecret is not trimmed before being passed to hashOtp', async () => {
  const otpSecret = '  original secret with spaces  ';
  const hashCalls = [];
  const service = createEmailOtpService(validConfiguration({
    otpSecret,
    generateOtp: () => OTP,
    hashOtp(otp, secret) {
      hashCalls.push({ otp, secret });
      return hashOtp(otp, secret);
    }
  }));

  await service.requestOtp(EMAIL);

  assert.equal(hashCalls[0].secret, otpSecret);
});

test('invalid injected generateOtp is rejected', () => {
  for (const generateOtp of [null, true, false, 0, 1, 'x', {}, [], () => {}].filter(value => typeof value !== 'function')) {
    assert.throws(() => createEmailOtpService(validConfiguration({ generateOtp })), error => {
      assertServiceError(error, 'INVALID_CONFIGURATION');
      return true;
    });
  }
});

test('invalid injected hashOtp is rejected', () => {
  for (const hashOtp of [null, true, false, 0, 1, 'x', {}, [], () => {}].filter(value => typeof value !== 'function')) {
    assert.throws(() => createEmailOtpService(validConfiguration({ hashOtp })), error => {
      assertServiceError(error, 'INVALID_CONFIGURATION');
      return true;
    });
  }
});

test('invalid configured subject is rejected', () => {
  for (const subject of [null, true, false, 0, 1, '', '   ', [], {}, 'Subject\r', 'Subject\n', 'Subject\r\nBcc:x@example.com']) {
    assert.throws(() => createEmailOtpService(validConfiguration({ subject })), error => {
      assertServiceError(error, 'INVALID_CONFIGURATION');
      return true;
    });
  }
});

test('custom English subject without CR/LF is accepted', async () => {
  const { service, sendCalls } = makeHarness({ subject: 'Custom AAU-Forum login subject' });

  await service.requestOtp(EMAIL);

  assert.equal(sendCalls[0].subject, 'Custom AAU-Forum login subject');
});

test('email is trimmed, lowercased, and same normalized value is used for storage and delivery', async () => {
  const { service, saveCalls, sendCalls } = makeHarness();

  await service.requestOtp('  USER@Example.COM  ');

  assert.equal(saveCalls[0].key, EMAIL);
  assert.equal(sendCalls[0].to, EMAIL);
});

test('invalid email is rejected before OTP generation, hashing, persistence, or delivery', async () => {
  const invalidEmails = [
    undefined,
    null,
    true,
    false,
    0,
    1,
    '',
    '   ',
    'abc',
    'not-an-email',
    'user@',
    '@example.com',
    'user@example',
    'user@example.',
    'user@.com',
    'user@example..com',
    'user@-example.com',
    'user@example-.com',
    'user@example .com',
    'user name@example.com',
    'user@@example.com',
    'user@example.com@example.com',
    'user@example.com\r\nBcc:x@example.com',
    `${'a'.repeat(65)}@example.com`,
    `a@${'b'.repeat(254)}.com`,
    `${'a'.repeat(244)}@example.com`
  ];

  for (const email of invalidEmails) {
    const generatorCalls = [];
    const hashCalls = [];
    const saveCalls = [];
    const sendCalls = [];
    const service = createEmailOtpService(validConfiguration({
      generateOtp() {
        generatorCalls.push(true);
        return OTP;
      },
      hashOtp(...args) {
        hashCalls.push(args);
        return Buffer.alloc(32);
      },
      otpStore: { async save(...args) { saveCalls.push(args); } },
      emailDelivery: { async sendEmail(message) { sendCalls.push(message); } }
    }));

    await assert.rejects(() => service.requestOtp(email), error => {
      assertServiceError(error, 'INVALID_EMAIL');
      return true;
    });

    assert.equal(generatorCalls.length, 0);
    assert.equal(hashCalls.length, 0);
    assert.equal(saveCalls.length, 0);
    assert.equal(sendCalls.length, 0);
  }
});

test('UserID is not interpreted as email address or used to infer a domain', async () => {
  const { service } = makeHarness();

  for (const email of ['123456', 'USERID123', 'user@example', 'user']) {
    await assert.rejects(() => service.requestOtp(email), error => {
      assertServiceError(error, 'INVALID_EMAIL');
      return true;
    });
  }
});

test('surrounding whitespace is trimmed before validation', async () => {
  const { service, saveCalls, sendCalls } = makeHarness();

  await service.requestOtp('\t USER@Example.com \n');

  assert.equal(saveCalls[0].key, EMAIL);
  assert.equal(sendCalls[0].to, EMAIL);
});

test('OTP generator is called exactly once', async () => {
  const { service, generatorCalls } = makeHarness();

  await service.requestOtp(EMAIL);

  assert.equal(generatorCalls.length, 1);
  assert.deepEqual(generatorCalls[0], 0);
});

test('generated OTP must be exactly six ASCII digits', async () => {
  for (const generated of ['000000', '000001', '001234', '123456', '999999']) {
    const hashCalls = [];
    const service = createEmailOtpService(validConfiguration({
      generateOtp: () => generated,
      hashOtp(otp, secret) {
        hashCalls.push({ otp, secret });
        return hashOtp(otp, secret);
      }
    }));

    await service.requestOtp(EMAIL);
    assert.equal(hashCalls[0].otp, generated);
  }
});

test('invalid generator output is rejected before hashing, persistence, or delivery', async () => {
  const invalidOutputs = [
    undefined,
    null,
    true,
    false,
    0,
    1,
    '',
    '12345',
    '1234567',
    '12345a',
    '123456 ',
    ' 123456',
    '123456\n',
    '１２３４５６',
    123456,
    {},
    [],
    [1, 2, 3, 4, 5, 6],
    () => '123456'
  ];

  for (const output of invalidOutputs) {
    const hashCalls = [];
    const saveCalls = [];
    const sendCalls = [];
    const service = createEmailOtpService(validConfiguration({
      generateOtp: () => output,
      hashOtp(...args) {
        hashCalls.push(args);
        return Buffer.alloc(32);
      },
      otpStore: { async save(...args) { saveCalls.push(args); } },
      emailDelivery: { async sendEmail(message) { sendCalls.push(message); } }
    }));

    await assert.rejects(() => service.requestOtp(EMAIL), error => {
      assertServiceError(error, 'OTP_GENERATION_FAILED');
      return true;
    });

    assert.equal(hashCalls.length, 0);
    assert.equal(saveCalls.length, 0);
    assert.equal(sendCalls.length, 0);
  }
});

test('generator rejection is safe OTP_GENERATION_FAILED', async () => {
  const saveCalls = [];
  const sendCalls = [];
  const service = createEmailOtpService(validConfiguration({
    generateOtp() {
      throw new Error('generator secret 123456');
    },
    otpStore: { async save(...args) { saveCalls.push(args); } },
    emailDelivery: { async sendEmail(message) { sendCalls.push(message); } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'OTP_GENERATION_FAILED');
    assert.ok(!error.message.includes('123456'));
    assert.ok(!error.message.includes('generator secret'));
    return true;
  });

  assert.equal(saveCalls.length, 0);
  assert.equal(sendCalls.length, 0);
});

test('hashOtp receives exact generated OTP and original secret', async () => {
  const hashCalls = [];
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    hashOtp(otp, secret) {
      hashCalls.push({ otp, secret });
      return hashOtp(otp, secret);
    }
  }));

  await service.requestOtp(EMAIL);

  assert.equal(hashCalls.length, 1);
  assert.equal(hashCalls[0].otp, OTP);
  assert.equal(hashCalls[0].secret, SECRET);
});

test('hash output must be 32-byte Buffer', async () => {
  const invalidHashes = [
    undefined,
    null,
    true,
    false,
    0,
    1,
    '',
    Buffer.alloc(0),
    Buffer.alloc(31),
    Buffer.alloc(33),
    Buffer.alloc(32).toString('hex'),
    new Uint8Array(32),
    [],
    {}
  ];

  for (const hashResult of invalidHashes) {
    const saveCalls = [];
    const sendCalls = [];
    const service = createEmailOtpService(validConfiguration({
      generateOtp: () => OTP,
      hashOtp: () => hashResult,
      otpStore: { async save(...args) { saveCalls.push(args); } },
      emailDelivery: { async sendEmail(message) { sendCalls.push(message); } }
    }));

    await assert.rejects(() => service.requestOtp(EMAIL), error => {
      assertServiceError(error, 'OTP_HASH_FAILED');
      return true;
    });

    assert.equal(saveCalls.length, 0);
    assert.equal(sendCalls.length, 0);
  }
});

test('hash rejection is safe OTP_HASH_FAILED and prevents persistence/delivery', async () => {
  const saveCalls = [];
  const sendCalls = [];
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    hashOtp() {
      throw new Error('hash secret 123456');
    },
    otpStore: { async save(...args) { saveCalls.push(args); } },
    emailDelivery: { async sendEmail(message) { sendCalls.push(message); } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'OTP_HASH_FAILED');
    assert.ok(!error.message.includes('123456'));
    assert.ok(!error.message.includes('hash secret'));
    return true;
  });

  assert.equal(saveCalls.length, 0);
  assert.equal(sendCalls.length, 0);
});

test('persistence completes before delivery starts', async () => {
  const order = [];
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    otpStore: {
      async save(key, hash) {
        order.push('save:start');
        await Promise.resolve();
        order.push('save:end');
        assert.ok(Buffer.isBuffer(hash));
        assert.equal(hash.length, 32);
      }
    },
    emailDelivery: {
      async sendEmail() {
        order.push('send');
      }
    }
  }));

  const result = await service.requestOtp(EMAIL);

  assert.equal(result, undefined);
  assert.deepEqual(order, ['save:start', 'save:end', 'send']);
});

test('persistence receives normalized email and 32-byte hash only', async () => {
  const { service, saveCalls } = makeHarness();

  await service.requestOtp('  USER@Example.COM ');

  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].key, EMAIL);
  assert.ok(Buffer.isBuffer(saveCalls[0].hash));
  assert.equal(saveCalls[0].hash.length, 32);
  assert.ok(saveCalls[0].hash.equals(hashOtp(OTP, SECRET)));
  assert.equal(saveCalls[0].hash.toString(), Buffer.from(saveCalls[0].hash).toString());
  assert.ok(!saveCalls[0].key.includes(OTP));
  assert.ok(!saveCalls[0].hash.includes(OTP));
});

test('persistence failure prevents delivery', async () => {
  const sendCalls = [];
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    otpStore: { async save() { throw new Error('database secret should not leak'); } },
    emailDelivery: { async sendEmail(message) { sendCalls.push(message); } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'OTP_STORE_FAILED');
    assert.ok(!error.message.includes('database secret'));
    return true;
  });

  assert.equal(sendCalls.length, 0);
});

test('persistence is not retried', async () => {
  let saveCount = 0;
  let sendCount = 0;
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    otpStore: { async save() { saveCount += 1; throw new Error('db failed'); } },
    emailDelivery: { async sendEmail() { sendCount += 1; } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'OTP_STORE_FAILED');
    return true;
  });

  assert.equal(saveCount, 1);
  assert.equal(sendCount, 0);
});

test('delivery happens exactly once on success', async () => {
  const { service, sendCalls } = makeHarness();

  const result = await service.requestOtp(EMAIL);

  assert.equal(result, undefined);
  assert.equal(sendCalls.length, 1);
});

test('email message is provider-independent and contains no sensitive fields', async () => {
  const { service, sendCalls } = makeHarness();

  await service.requestOtp('  USER@Example.COM ');

  const message = sendCalls[0];
  assert.deepEqual(Object.keys(message).sort(), ['subject', 'text', 'to']);
  assert.equal(message.to, EMAIL);
  assert.equal(message.subject, DEFAULT_SUBJECT);
  assert.equal(message.text, `Your AAU-Forum one-time login code is ${OTP}. Use it to sign in.`);
  assert.match(message.subject, /^[A-Za-z]/);
  assert.ok(message.text.includes(OTP));
  assert.ok(!JSON.stringify(message).includes(SECRET));
  assert.ok(!('otpSecret' in message));
  assert.ok(!('secret' in message));
  assert.ok(!('hash' in message));
  assert.ok(!('otpHash' in message));
  assert.ok(!('userId' in message));
  assert.ok(!('Userid' in message));
  assert.ok(!('from' in message));
  assert.ok(!('html' in message));
  assert.ok(!('replyTo' in message));
  assert.ok(!('messageId' in message));
  assert.ok(!('providerResponse' in message));
});

test('no arbitrary properties are forwarded to delivery', async () => {
  const { service, sendCalls } = makeHarness();

  await service.requestOtp(EMAIL);

  assert.deepEqual(Object.keys(sendCalls[0]).sort(), ['subject', 'text', 'to']);
});

test('storage error becomes safe OTP_STORE_FAILED', async () => {
  const providerError = new Error('database provider secret');
  providerError.cause = 'db';
  providerError.response = { secret: 'x' };
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    otpStore: { async save() { throw providerError; } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'OTP_STORE_FAILED');
    assert.equal(error.message, 'OTP persistence failed');
    assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes(OTP));
    assert.ok(!error.message.includes(SECRET));
    assert.ok(!error.message.includes('database provider secret'));
    return true;
  });
});

test('delivery error becomes safe EMAIL_DELIVERY_FAILED', async () => {
  const providerError = new Error('provider secret; recipient user@example.com; messageId=123');
  providerError.cause = 'provider';
  providerError.response = { secret: 'x' };
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    otpStore: { async save() {} },
    emailDelivery: { async sendEmail() { throw providerError; } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'EMAIL_DELIVERY_FAILED');
    assert.equal(error.message, 'Email delivery failed');
    assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes('provider secret'));
    assert.ok(!error.message.includes('user@example.com'));
    assert.ok(!error.message.includes('messageId'));
    assert.ok(!error.message.includes(OTP));
    return true;
  });
});

test('delivery failure does not invalidate token', async () => {
  let invalidateCount = 0;
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    otpStore: {
      async save() {},
      async invalidate() { invalidateCount += 1; }
    },
    emailDelivery: { async sendEmail() { throw new Error('delivery failed'); } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'EMAIL_DELIVERY_FAILED');
    return true;
  });

  assert.equal(invalidateCount, 0);
});

test('delivery is not retried', async () => {
  let saveCount = 0;
  let sendCount = 0;
  const service = createEmailOtpService(validConfiguration({
    generateOtp: () => OTP,
    otpStore: { async save() { saveCount += 1; } },
    emailDelivery: { async sendEmail() { sendCount += 1; throw new Error('delivery failed'); } }
  }));

  await assert.rejects(() => service.requestOtp(EMAIL), error => {
    assertServiceError(error, 'EMAIL_DELIVERY_FAILED');
    return true;
  });

  assert.equal(saveCount, 1);
  assert.equal(sendCount, 1);
});

test('requestOtp returns undefined and exposes no OTP, hash, body, provider response, or message ID', async () => {
  const { service } = makeHarness({
    emailDelivery: {
      async sendEmail() {
        return { messageId: 'provider-message-id', rawResponse: { secret: 'x' } };
      }
    }
  });

  const result = await service.requestOtp(EMAIL);

  assert.equal(result, undefined);
  assert.ok(!('otp' in service));
  assert.ok(!('otpSecret' in service));
});

test('no logging occurs', async () => {
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const logged = [];

  console.log = (...args) => logged.push(['log', ...args]);
  console.warn = (...args) => logged.push(['warn', ...args]);
  console.error = (...args) => logged.push(['error', ...args]);

  try {
    const service = createEmailOtpService(validConfiguration({
      generateOtp: () => OTP,
      otpStore: { async save() {} },
      emailDelivery: { async sendEmail() { throw new Error('provider secret'); } }
    }));

    await assert.rejects(() => service.requestOtp(EMAIL), error => {
      assertServiceError(error, 'EMAIL_DELIVERY_FAILED');
      return true;
    });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }

  assert.deepEqual(logged, []);
});

test('EmailOtpServiceError has stable name, safe code, and no cause', () => {
  const error = new EmailOtpServiceError('TEST_CODE', 'Safe message');

  assert.ok(error instanceof Error);
  assert.ok(error instanceof EmailOtpServiceError);
  assert.equal(error.name, 'EmailOtpServiceError');
  assert.equal(error.code, 'TEST_CODE');
  assert.equal(error.message, 'Safe message');
  assert.equal(error.cause, undefined);
});
