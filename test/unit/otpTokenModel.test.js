'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { OTPToken } = require('../../models/OTPToken');

const VALID_OTP = '123456';
const VALID_EMAIL = 'user@example.com';
const VALID_EXPIRES_AT = new Date('2026-01-01T00:00:00.000Z');

function validDocument(overrides = {}) {
  return {
    emailNormalized: VALID_EMAIL,
    otpHash: Buffer.alloc(32, 0xab),
    expiresAt: VALID_EXPIRES_AT,
    ...overrides
  };
}

test('valid OTPToken document passes offline validation', async () => {
  const token = new OTPToken(validDocument());
  await assert.doesNotReject(token.validate());

  assert.equal(token.emailNormalized, VALID_EMAIL);
  assert.ok(Buffer.isBuffer(token.otpHash));
  assert.equal(token.otpHash.length, 32);
  assert.equal(token.expiresAt.toISOString(), VALID_EXPIRES_AT.toISOString());
  assert.equal(token.failedAttempts, 0);
});

test('missing emailNormalized is rejected', async () => {
  const token = new OTPToken(validDocument({ emailNormalized: undefined }));
  await assert.rejects(token.validate(), error => {
    assert.ok(error.errors.emailNormalized);
    return true;
  });
});

test('empty or whitespace-only emailNormalized is rejected', async () => {
  for (const emailNormalized of ['', '   ', '\t', '\n', ' \t\n ']) {
    const token = new OTPToken(validDocument({ emailNormalized }));
    await assert.rejects(token.validate(), error => {
      assert.ok(error.errors.emailNormalized);
      return true;
    });
  }
});

test('emailNormalized trims leading and trailing whitespace and lowercases during validation', async () => {
  const token = new OTPToken(validDocument({ emailNormalized: '  USER@Example.COM  ' }));
  await token.validate();

  assert.equal(token.emailNormalized, 'user@example.com');
});

test('email normalization uses Mongoose document validation/casting', async () => {
  const token = new OTPToken(validDocument({ emailNormalized: '  MixedCase@Example.ORG \t' }));
  await token.validate();

  assert.equal(token.emailNormalized, 'mixedcase@example.org');
});

test('missing otpHash is rejected', async () => {
  const token = new OTPToken(validDocument({ otpHash: undefined }));
  await assert.rejects(token.validate(), error => {
    assert.ok(error.errors.otpHash);
    return true;
  });
});

test('otpHash shorter than 32 bytes is rejected', async () => {
  for (const otpHash of [Buffer.alloc(0), Buffer.alloc(1), Buffer.alloc(31), Buffer.from('x'.repeat(31))]) {
    const token = new OTPToken(validDocument({ otpHash }));
    await assert.rejects(token.validate(), error => {
      assert.ok(error.errors.otpHash);
      return true;
    });
  }
});

test('otpHash longer than 32 bytes is rejected', async () => {
  for (const otpHash of [Buffer.alloc(33), Buffer.alloc(64), Buffer.from('x'.repeat(33))]) {
    const token = new OTPToken(validDocument({ otpHash }));
    await assert.rejects(token.validate(), error => {
      assert.ok(error.errors.otpHash);
      return true;
    });
  }
});

test('valid 32-byte Buffer is accepted', async () => {
  const hash = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
  const token = new OTPToken(validDocument({ otpHash: hash }));
  await assert.doesNotReject(token.validate());

  assert.ok(Buffer.isBuffer(token.otpHash));
  assert.equal(token.otpHash.length, 32);
  assert.equal(token.otpHash.equals(hash), true);
});

test('raw OTP strings are rejected as hash values', async () => {
  const rawOtpValues = [
    VALID_OTP,
    '000000',
    '999999',
    '123456\n',
    ' 123456',
    '123456 ',
    'not-a-code'
  ];

  for (const otpHash of rawOtpValues) {
    const token = new OTPToken(validDocument({ otpHash }));
    await assert.rejects(token.validate(), error => {
      assert.ok(error.errors.otpHash);
      return true;
    });
  }
});

test('model does not define raw OTP or secret fields', () => {
  const paths = Object.keys(OTPToken.schema.paths);
  const forbiddenFields = [
    'otp',
    'rawOtp',
    'OTP',
    'code',
    'secret',
    'otpSecret',
    'hmacSecret',
    'password',
    'userId',
    'usedAt',
    'invalidatedAt',
    'maxFailedAttempts'
  ];

  for (const field of forbiddenFields) {
    assert.equal(paths.includes(field), false);
  }
});

test('schema contains only intended fields plus automatic Mongo version key', () => {
  assert.deepEqual(Object.keys(OTPToken.schema.paths).sort(), [
    '__v',
    '_id',
    'createdAt',
    'emailNormalized',
    'expiresAt',
    'failedAttempts',
    'otpHash',
    'updatedAt'
  ]);
});

test('missing expiresAt is rejected', async () => {
  const token = new OTPToken(validDocument({ expiresAt: undefined }));
  await assert.rejects(token.validate(), error => {
    assert.ok(error.errors.expiresAt);
    return true;
  });
});

test('invalid expiresAt is rejected', async () => {
  for (const expiresAt of ['not-a-date', new Date(NaN), NaN, null, '']) {
    const token = new OTPToken(validDocument({ expiresAt }));
    await assert.rejects(token.validate(), error => {
      assert.ok(error.errors.expiresAt);
      return true;
    });
  }
});

test('valid expiresAt Date is accepted', async () => {
  const token = new OTPToken(validDocument({ expiresAt: '2026-01-01T00:00:00.000Z' }));
  await assert.doesNotReject(token.validate());

  assert.ok(token.expiresAt instanceof Date);
  assert.equal(token.expiresAt.toISOString(), '2026-01-01T00:00:00.000Z');
});

test('missing failedAttempts receives default zero', async () => {
  const token = new OTPToken(validDocument({ failedAttempts: undefined }));
  await assert.doesNotReject(token.validate());

  assert.equal(token.failedAttempts, 0);
});

test('negative failedAttempts is rejected', async () => {
  const token = new OTPToken(validDocument({ failedAttempts: -1 }));
  await assert.rejects(token.validate(), error => {
    assert.ok(error.errors.failedAttempts);
    return true;
  });
});

test('valid positive failedAttempts is accepted', async () => {
  const token = new OTPToken(validDocument({ failedAttempts: 3 }));
  await assert.doesNotReject(token.validate());

  assert.equal(token.failedAttempts, 3);
});

test('collection name is otp_tokens', () => {
  assert.equal(OTPToken.collection.name, 'otp_tokens');
  assert.equal(OTPToken.modelName, 'OTPToken');
});

test('timestamps are enabled', () => {
  assert.equal(OTPToken.schema.options.timestamps, true);
});

test('emailNormalized path is required, trimmed, lowercased and unique', () => {
  const path = OTPToken.schema.path('emailNormalized');
  assert.equal(path.instance, 'String');
  assert.equal(path.options.required, true);
  assert.equal(path.options.trim, true);
  assert.equal(path.options.lowercase, true);
  assert.equal(path.options.unique, true);
  assert.equal(path.isRequired, true);
});

test('otpHash path is required Mongoose Buffer with 32-byte validation', () => {
  const path = OTPToken.schema.path('otpHash');
  assert.equal(path.instance, 'Buffer');
  assert.equal(path.options.required, true);
  assert.equal(path.isRequired, true);
  assert.ok(path.options.validate);
});

test('expiresAt path is required Date', () => {
  const path = OTPToken.schema.path('expiresAt');
  assert.equal(path.instance, 'Date');
  assert.equal(path.options.required, true);
  assert.equal(path.isRequired, true);
});

test('failedAttempts path is required Number with default zero and minimum zero', () => {
  const path = OTPToken.schema.path('failedAttempts');
  assert.equal(path.instance, 'Number');
  assert.equal(path.options.required, true);
  assert.equal(path.options.default, 0);
  assert.equal(path.defaultValue, 0);
  assert.equal(path.options.min, 0);
  assert.equal(path.isRequired, true);
});

test('unique index exists once on emailNormalized', () => {
  const indexes = OTPToken.schema.indexes();
  const uniqueIndexes = indexes.filter(([fields, options]) => fields.emailNormalized === 1 && options.unique === true);

  assert.equal(uniqueIndexes.length, 1);
});

test('TTL index exists on expiresAt with expireAfterSeconds zero', () => {
  const indexes = OTPToken.schema.indexes();
  const ttlIndexes = indexes.filter(([fields, options]) => fields.expiresAt === 1 && options.expireAfterSeconds === 0);

  assert.equal(ttlIndexes.length, 1);
});

test('no unnecessary custom version field is declared', () => {
  assert.equal(OTPToken.schema.options.versionKey, '__v');
  assert.equal(Object.keys(OTPToken.schema.paths).includes('version'), false);
});
