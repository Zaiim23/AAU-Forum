'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { safeLocalUrl, safeImageUrl, safeProfileHref } = require('../../public/js/safeNavigation');

test('safeLocalUrl permits safe same-origin paths and #', () => {
  for (const value of [
    '#',
    '/',
    '/posts',
    '/post/0123456789abcdef01234567',
    '/Events/event-1',
    '/Polls?x=1#results',
    '/Messages/0123456789abcdef01234567?from=notification',
    '/post/%E2%9C%93'
  ]) {
    assert.equal(safeLocalUrl(value), value, value);
  }
});

test('safeLocalUrl rejects external, protocol-relative, scheme, backslash, control, and whitespace-obfuscated URLs', () => {
  const rejected = [
    null,
    undefined,
    '',
    ' ',
    'relative',
    './relative',
    '../relative',
    'http://evil.example/',
    'https://evil.example/',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'javascript&#58;alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:user@example.com',
    '//evil.example',
    '//evil.example/path',
    '/\\evil.example',
    '/\\\\evil.example',
    '\\evil.example',
    '\\/evil.example',
    '/foo\\bar',
    '/foo\nbar',
    '/foo\rbar',
    '/foo\tbar',
    '/foo bar',
    '/foo\fbar',
    '/foo\vbar',
    '/foo\0bar',
    ' /foo',
    '/foo ',
    '\n/foo',
    '/foo\u00a0bar',
    '/%5c%5cevil',
    '/%5Cevil',
    '/%0aevil',
    '/%0Devil',
    '/%09evil',
    '/%20evil',
    '/%7fevil',
    '#foo',
    '#javascript:alert(1)',
    'javascript://evil'
  ];

  for (const value of rejected) assert.equal(safeLocalUrl(value), null, String(value));
});

test('safeImageUrl permits safe same-origin image source paths but rejects # and external or unsafe URLs', () => {
  assert.equal(safeImageUrl('/images/default.png'), '/images/default.png');
  assert.equal(safeImageUrl('/uploads/123-image.webp'), '/uploads/123-image.webp');

  for (const value of [
    null,
    undefined,
    '',
    '#',
    'javascript:alert(1)',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'https://evil.example/image.png',
    '//evil.example/image.png',
    '/images/\\evil.png',
    '/images/\nevil.png',
    '/images/ evil.png'
  ]) {
    assert.equal(safeImageUrl(value), null, String(value));
  }
});

test('safeProfileHref accepts ObjectId-shaped ids only and cannot inject path/query/scheme content', () => {
  const id = '0123456789abcdef01234567';
  assert.equal(safeProfileHref(id), `/profile/${id}`);

  for (const value of [
    null,
    undefined,
    '',
    'user-1',
    '../evil',
    '0123456789abcdef01234567/..',
    '0123456789abcdef01234567?x=1',
    '0123456789abcdef01234567#x',
    '0123456789abcdef01234567\\x',
    'javascript:alert(1)',
    '<img src=x onerror=alert(1)>'
  ]) {
    assert.equal(safeProfileHref(value), '#', String(value));
  }
});
