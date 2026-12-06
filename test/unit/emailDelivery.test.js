'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createEmailDelivery, EmailDeliveryError } = require('../../services/emailDelivery');

const FROM = 'forum@example.com';
const TO = 'User@Example.com';
const SUBJECT = 'One-time login code';
const TEXT = 'Your six-digit code is 123456.';

function asyncTransport(send = async () => {}) {
  const calls = [];
  return {
    calls,
    async send(message) {
      calls.push(message);
      return send(message);
    }
  };
}

function assertEmailDeliveryError(error, code) {
  assert.ok(error instanceof EmailDeliveryError);
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'EmailDeliveryError');
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  assert.ok(error.message.length > 0);
}

function assertInvalidConfiguration(fn) {
  assert.throws(fn, error => {
    assertEmailDeliveryError(error, 'INVALID_CONFIGURATION');
    return true;
  });
}

async function assertInvalidMessage(fn, transport) {
  await assert.rejects(fn, error => {
    assertEmailDeliveryError(error, 'INVALID_MESSAGE');
    return true;
  });
  assert.equal(transport.calls.length, 0);
}

test('valid factory configuration is accepted', () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  assert.equal(typeof delivery.sendEmail, 'function');
});

test('missing, null, or invalid options are rejected', () => {
  for (const options of [undefined, null, true, false, 0, 1, 'x', [], () => {}]) {
    assertInvalidConfiguration(() => createEmailDelivery(options));
  }
});

test('missing or invalid transports are rejected', () => {
  for (const transport of [undefined, null, true, false, 0, 1, 'x', [], () => {}, {}, { send: null }, { send: true }]) {
    assertInvalidConfiguration(() => createEmailDelivery({ transport, from: FROM }));
  }
});

test('transport without a send function is rejected', () => {
  assertInvalidConfiguration(() => createEmailDelivery({ transport: { send: 'send' }, from: FROM }));
  assertInvalidConfiguration(() => createEmailDelivery({ transport: {}, from: FROM }));
});

test('missing or invalid from addresses are rejected', () => {
  for (const from of [undefined, null, true, false, 0, 1, '', '   ', [], {}]) {
    assertInvalidConfiguration(() => createEmailDelivery({ transport: asyncTransport(), from }));
  }
});

test('invalid sender addresses are rejected', () => {
  for (const from of ['abc', 'not-an-email', 'forum@', '@example.com', 'forum@example', 'forum@example.', 'forum@.com', 'forum@example..com', 'forum@-example.com', 'forum@example-.com', 'forum@example.com\r\nBcc:x@example.com']) {
    assertInvalidConfiguration(() => createEmailDelivery({ transport: asyncTransport(), from }));
  }
});

test('invalid configuration throws EmailDeliveryError with INVALID_CONFIGURATION', () => {
  try {
    createEmailDelivery({ transport: {}, from: FROM });
    assert.fail('Expected createEmailDelivery to throw');
  } catch (error) {
    assertEmailDeliveryError(error, 'INVALID_CONFIGURATION');
  }
});

test('valid email is sent through transport', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  await delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT });

  assert.equal(transport.calls.length, 1);
  assert.deepEqual(transport.calls[0], {
    to: 'user@example.com',
    from: FROM,
    subject: SUBJECT,
    text: TEXT
  });
});

test('sendEmail returns a Promise and resolves to undefined', async () => {
  const transport = asyncTransport(async () => ({ messageId: 'provider-id' }));
  const delivery = createEmailDelivery({ transport, from: FROM });

  const result = delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT });

  assert.ok(result instanceof Promise);
  assert.equal(await result, undefined);
});

test('valid recipient is normalized with trim and lowercase', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  await delivery.sendEmail({ to: '  USER@Example.COM  ', subject: SUBJECT, text: TEXT });

  assert.equal(transport.calls[0].to, 'user@example.com');
});

test('configured from address is used', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  await delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT, from: 'attacker@example.com' });

  assert.equal(transport.calls[0].from, FROM);
});

test('subject and text are forwarded unchanged', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });
  const subject = '  Subject with spaces  ';
  const text = '  Text with spaces\nand a second line  ';

  await delivery.sendEmail({ to: TO, subject, text });

  assert.equal(transport.calls[0].subject, subject);
  assert.equal(transport.calls[0].text, text);
});

test('optional html is forwarded correctly', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });
  const html = '<p>Your code is <strong>123456</strong></p>';

  await delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT, html });

  assert.equal(transport.calls[0].html, html);
});

test('optional replyTo is trimmed and forwarded correctly', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  await delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT, replyTo: '  Support@Example.com  ' });

  assert.equal(transport.calls[0].replyTo, 'Support@Example.com');
});

test('omitted optional fields are not included in transport message', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  await delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT });

  assert.deepEqual(Object.keys(transport.calls[0]).sort(), ['from', 'subject', 'text', 'to']);
  assert.ok(!('html' in transport.calls[0]));
  assert.ok(!('replyTo' in transport.calls[0]));
});

test('invalid recipients are rejected and transport is not called', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });
  const invalidRecipients = [
    '',
    '   ',
    'abc',
    'not-an-email',
    'user@example',
    'user@',
    '@example.com',
    'user@example.com@example.com',
    'user@@example.com',
    'user@example.',
    'user@.example',
    'user@example..com',
    'user@-example.com',
    'user@example-.com',
    'user@example .com',
    'user name@example.com',
    'user@example.com\r\nBcc:x@example.com'
  ];

  for (const to of invalidRecipients) {
    await assertInvalidMessage(() => delivery.sendEmail({ to, subject: SUBJECT, text: TEXT }), transport);
  }
});

test('missing or invalid message objects are rejected', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  for (const message of [undefined, null, true, false, 0, 1, 'x', [], () => {}]) {
    await assertInvalidMessage(() => delivery.sendEmail(message), transport);
  }
});

test('missing or empty subject is rejected', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  for (const subject of [undefined, null, true, false, 0, 1, '', '   ', [], {}]) {
    await assertInvalidMessage(() => delivery.sendEmail({ to: TO, subject, text: TEXT }), transport);
  }
});

test('subject containing CR or LF is rejected', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  for (const subject of ['Hello\rWorld', 'Hello\nWorld', 'Hello\r\nWorld', '\r\nBcc:x@example.com', 'Hello\n', 'Hello\r']) {
    await assertInvalidMessage(() => delivery.sendEmail({ to: TO, subject, text: TEXT }), transport);
  }
});

test('missing or empty text is rejected', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  for (const text of [undefined, null, true, false, 0, 1, '', '   ', [], {}]) {
    await assertInvalidMessage(() => delivery.sendEmail({ to: TO, subject: SUBJECT, text }), transport);
  }
});

test('invalid optional html is rejected', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  for (const html of [null, true, false, 0, 1, '', '   ', [], {}]) {
    await assertInvalidMessage(() => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT, html }), transport);
  }
});

test('invalid optional replyTo is rejected', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  for (const replyTo of [null, true, false, 0, 1, '', '   ', 'not-an-email', 'support@example', 'support@example.', [], {}]) {
    await assertInvalidMessage(() => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT, replyTo }), transport);
  }
});

test('message validation errors use EmailDeliveryError with INVALID_MESSAGE', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });

  await assert.rejects(
    () => delivery.sendEmail({ to: 'not-an-email', subject: SUBJECT, text: TEXT }),
    error => {
      assertEmailDeliveryError(error, 'INVALID_MESSAGE');
      return true;
    }
  );
  assert.equal(transport.calls.length, 0);
});

test('fixed sender and message filtering are preserved', async () => {
  const transport = asyncTransport();
  const delivery = createEmailDelivery({ transport, from: FROM });
  const message = {
    to: TO,
    subject: SUBJECT,
    text: TEXT,
    html: '<p>Hello</p>',
    replyTo: 'support@example.com',
    from: 'attacker@example.com',
    otp: '123456',
    secret: 'do-not-forward',
    messageId: 'do-not-forward',
    unknown: 'do-not-forward'
  };

  await delivery.sendEmail(message);

  const sent = transport.calls[0];
  assert.notEqual(sent, message);
  assert.equal(sent.from, FROM);
  assert.deepEqual(Object.keys(sent).sort(), ['from', 'html', 'replyTo', 'subject', 'text', 'to']);
  assert.ok(!('otp' in sent));
  assert.ok(!('secret' in sent));
  assert.ok(!('messageId' in sent));
  assert.ok(!('unknown' in sent));
});

test('standard Promise returned by transport is accepted', async () => {
  const transport = {
    send: message => Promise.resolve({ messageId: 'provider-id' })
  };
  const delivery = createEmailDelivery({ transport, from: FROM });

  await assert.doesNotReject(() => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT }));
});

test('valid thenable returned by transport is accepted', async () => {
  const transport = {
    send: message => ({
      then(onFulfilled) {
        return Promise.resolve(onFulfilled(undefined));
      }
    })
  };
  const delivery = createEmailDelivery({ transport, from: FROM });

  await assert.doesNotReject(() => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT }));
});

test('rejected thenable is handled as transport failure', async () => {
  const transport = {
    send: message => ({
      then(onFulfilled, onRejected) {
        return Promise.resolve(onRejected(new Error('provider rejected with secret details')));
      }
    })
  };
  const delivery = createEmailDelivery({ transport, from: FROM });

  await assert.rejects(
    () => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT }),
    error => {
      assertEmailDeliveryError(error, 'TRANSPORT_FAILED');
      assert.equal(error.message, 'Email delivery failed');
      assert.equal(error.cause, undefined);
      return true;
    }
  );
});

test('transport returning regular value instead of Promise-like value results in TRANSPORT_FAILED', async () => {
  for (const result of [undefined, null, true, false, 0, 1, 'x', {}, [], { then: null }, { then: true }]) {
    const transport = { send: () => result };
    const delivery = createEmailDelivery({ transport, from: FROM });

    await assert.rejects(
      () => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT }),
      error => {
        assertEmailDeliveryError(error, 'TRANSPORT_FAILED');
        return true;
      }
    );
  }
});

test('transport throwing synchronously results in TRANSPORT_FAILED', async () => {
  const transport = {
    send: () => {
      throw new Error('provider secret should not leak');
    }
  };
  const delivery = createEmailDelivery({ transport, from: FROM });

  await assert.rejects(
    () => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT }),
    error => {
      assertEmailDeliveryError(error, 'TRANSPORT_FAILED');
      assert.equal(error.message, 'Email delivery failed');
      assert.equal(error.cause, undefined);
      return true;
    }
  );
});

test('rejected transport Promise produces sanitized EmailDeliveryError', async () => {
  const providerError = new Error('provider failed; secret=abc; recipient=user@example.com; messageId=123');
  providerError.secret = 'secret';
  const transport = { send: async () => { throw providerError; } };
  const delivery = createEmailDelivery({ transport, from: FROM });

  await assert.rejects(
    () => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT }),
    error => {
      assertEmailDeliveryError(error, 'TRANSPORT_FAILED');
      assert.equal(error.message, 'Email delivery failed');
      assert.equal(error.cause, undefined);
      assert.ok(!('originalError' in error));
      assert.ok(!('providerError' in error));
      assert.ok(!error.message.includes('provider failed'));
      assert.ok(!error.message.includes('secret'));
      assert.ok(!error.message.includes('user@example.com'));
      assert.ok(!error.message.includes('messageId'));
      return true;
    }
  );
});

test('provider return values and message IDs are not exposed', async () => {
  const transport = asyncTransport(async () => ({ messageId: 'provider-message-id', rawResponse: { secret: 'x' } }));
  const delivery = createEmailDelivery({ transport, from: FROM });

  const result = await delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT });

  assert.equal(result, undefined);
});

test('errors are not silently swallowed', async () => {
  const transport = { send: async () => { throw new Error('provider failed'); } };
  const delivery = createEmailDelivery({ transport, from: FROM });

  await assert.rejects(() => delivery.sendEmail({ to: TO, subject: SUBJECT, text: TEXT }), EmailDeliveryError);
});

test('EmailDeliveryError has stable name, code, and Error prototype', () => {
  const error = new EmailDeliveryError('TEST_CODE', 'Safe message');

  assert.ok(error instanceof Error);
  assert.ok(error instanceof EmailDeliveryError);
  assert.equal(error.name, 'EmailDeliveryError');
  assert.equal(error.code, 'TEST_CODE');
  assert.equal(error.message, 'Safe message');
});
