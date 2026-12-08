'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CONTENT_LIMITS,
  readOptionalText,
  readPollOptions,
  readRequiredDate,
  readRequiredText,
  readTags
} = require('../../services/contentLimits');

const invalidValues = [null, undefined, false, true, 0, 1, [], {}, { toString() { throw new Error('no'); } }, { toJSON() { throw new Error('no'); } }, ['a'], { $gt: '' }, { rendered: true }];

test('required + optional per-field boundaries accept exactly max + reject max + 1 + shorter + malformed + don’t truncate', () => {
  assert.equal(readRequiredText('a', 1), 'a');
  assert.equal(readRequiredText('aa', 1), null);
  for (const value of [2, 50, 100, 500, 1000, 5000, 10000]) {
    assert.equal(readRequiredText('a'.repeat(value - 1), value), 'a'.repeat(value - 1));
    assert.equal(readRequiredText('a'.repeat(value), value), 'a'.repeat(value));
    assert.equal(readRequiredText('a'.repeat(value + 1), value), null);
  }

  assert.equal(readRequiredText('  padded value  ', 100), 'padded value');
  assert.equal(readRequiredText('🌍'.repeat(50), 100), '🌍'.repeat(50)); // JavaScript length counts UTF-16 code units + doesn’t mutate UTF-8.
  assert.equal(readRequiredText('🌍'.repeat(51), 100), null);
  assert.equal(readRequiredText('', 100), null);
  assert.equal(readRequiredText('   ', 100), null);
  assert.equal(readRequiredText(` ${'a'.repeat(100)} `, 100), 'a'.repeat(100));
  assert.equal(readRequiredText(` ${'a'.repeat(101)} `, 100), null);
  for (const value of invalidValues) assert.equal(readRequiredText(value, 100), null);

  assert.equal(readOptionalText(undefined, 500), '');
  assert.equal(readOptionalText(null, 500), null);
  assert.equal(readOptionalText('', 500), '');
  assert.equal(readOptionalText('a'.repeat(500), 500), 'a'.repeat(500));
  assert.equal(readOptionalText('a'.repeat(501), 500), null);
  assert.equal(readOptionalText('a'.repeat(499), 500), 'a'.repeat(499));
  for (const value of invalidValues.filter(value => value !== null && value !== undefined && value !== '')) assert.equal(readOptionalText(value, 500), null);
});

test('tags normalize existing format + enforce per-tag count + length + aggregate + malformed + nested + arrays + don’t truncate', () => {
  assert.deepEqual(readTags(''), []);
  assert.deepEqual(readTags(undefined), []);
  assert.deepEqual(readTags(null), []);
  assert.deepEqual(readTags(' Study , OTHER ,study '), ['study', 'other', 'study']); // Existing tag normalization doesn’t deduplicate.
  assert.deepEqual(readTags('a'.repeat(CONTENT_LIMITS.tagLength)), ['a'.repeat(CONTENT_LIMITS.tagLength)]);
  assert.equal(readTags('a'.repeat(CONTENT_LIMITS.tagLength + 1)), null);
  assert.deepEqual(readTags(Array.from({ length: CONTENT_LIMITS.maxTagsPerItem }, (_, i) => `tag${i}`).join(',')), Array.from({ length: CONTENT_LIMITS.maxTagsPerItem }, (_, i) => `tag${i}`));
  assert.equal(readTags(Array.from({ length: CONTENT_LIMITS.maxTagsPerItem + 1 }, (_, i) => `tag${i}`).join(',')), null);
  assert.deepEqual(readTags(`${'a'.repeat(49)},${'b'.repeat(49)},${'c'.repeat(49)},${'d'.repeat(49)},${'e'.repeat(49)}`), ['a'.repeat(49), 'b'.repeat(49), 'c'.repeat(49), 'd'.repeat(49), 'e'.repeat(49)]);
  assert.equal(readTags(Array.from({ length: 10 }, () => 'a'.repeat(30)).join(',')), null); // Tag count first in this fixture.
  assert.equal(readTags(Array.from({ length: 10 }, () => 'a'.repeat(26)).join(',')), null);
  for (const value of invalidValues.filter(value => value !== null && value !== undefined && value !== '')) assert.equal(readTags(value), null);
});

test('aggregate tag length boundary accepts exactly max + rejects max + 1', () => {
  const underMaximum = ['a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50), 'd'.repeat(50), 'e'.repeat(49)].join(',');
  const exactMaximum = ['a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50), 'd'.repeat(50), 'e'.repeat(50)].join(',');
  const oneOverMaximum = ['a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50), 'd'.repeat(50), 'e'.repeat(49), 'f'.repeat(2)].join(',');

  assert.equal(readTags(underMaximum)?.reduce((sum, tag) => sum + tag.length, 0), CONTENT_LIMITS.maxTagTotalLength - 1);
  assert.equal(readTags(exactMaximum)?.reduce((sum, tag) => sum + tag.length, 0), CONTENT_LIMITS.maxTagTotalLength);
  assert.equal(readTags(oneOverMaximum), null);
});

test('aggregate poll-option length boundary accepts exactly max + rejects max + 1', () => {
  // Twenty options of length 249/250 would exceed per-option? Use 200-character options + remainder + blank filtering.
  function pollWithTotal(totalLength) {
    const options = [];
    let remaining = totalLength;
    while (remaining > 0) {
      const length = Math.min(CONTENT_LIMITS.pollOption, remaining);
      options.push('a'.repeat(length));
      remaining -= length;
    }
    // Keep at least two; totalLength in this test is always sufficiently large.
    return options.join(',');
  }
  assert.equal(readPollOptions(pollWithTotal(CONTENT_LIMITS.maxPollTotalLength - 1))?.reduce((sum, option) => sum + option.length, 0), CONTENT_LIMITS.maxPollTotalLength - 1);
  assert.equal(readPollOptions(pollWithTotal(CONTENT_LIMITS.maxPollTotalLength))?.reduce((sum, option) => sum + option.length, 0), CONTENT_LIMITS.maxPollTotalLength);
  assert.equal(readPollOptions(pollWithTotal(CONTENT_LIMITS.maxPollTotalLength + 1)), null);
});

test('poll options enforce two + count + per-option + total aggregate + malformed + nested + don’t truncate', () => {
  assert.deepEqual(readPollOptions(''), []); // Caller renders fewer-than-two.
  const emptyOptions = readPollOptions(' ,,  ');
  assert.deepEqual(emptyOptions, []); // Caller renders fewer-than-two.
  assert.equal(emptyOptions.length < 2, true);

  assert.deepEqual(readPollOptions(' A , B , C '), ['A', 'B', 'C']);
  assert.deepEqual(readPollOptions('A,B'), ['A', 'B']);
  const two = readPollOptions('A,B');
  assert.equal(two.length, 2);
  const max = readPollOptions(Array.from({ length: CONTENT_LIMITS.maxPollOptions }, (_, i) => `o${i}`).join(','));
  assert.equal(max.length, CONTENT_LIMITS.maxPollOptions);
  assert.equal(readPollOptions(Array.from({ length: CONTENT_LIMITS.maxPollOptions + 1 }, (_, i) => `o${i}`).join(',')), null);

  assert.deepEqual(readPollOptions(`${'a'.repeat(CONTENT_LIMITS.pollOption)},B`), ['a'.repeat(CONTENT_LIMITS.pollOption), 'B']);
  assert.equal(readPollOptions(`${'a'.repeat(CONTENT_LIMITS.pollOption + 1)},B`), null);
  for (const value of invalidValues) assert.equal(readPollOptions(value), null);
});

test('required dates accept valid rendered + ISO + date-local forms + reject malformed + nested + padded + non-string + invalid calendar dates', () => {
  assert.equal(readRequiredDate('2026-12-08T10:00:00.000Z'), '2026-12-08T10:00:00.000Z');
  assert.equal(readRequiredDate('2026-12-08T10:00'), '2026-12-08T10:00');
  assert.equal(readRequiredDate('2026-12-08'), '2026-12-08');
  assert.equal(readRequiredDate(' 2026-12-08T10:00:00.000Z'), null); // No untrimmed output.
  assert.equal(readRequiredDate('2026-12-08T10:00:00.000Z '), null);
  assert.equal(readRequiredDate('2026-02-30'), null);
  for (const value of [...invalidValues, '', '   ', 'not-a-date', '2026-13-01', '2026-12-32', 'tomorrow', '0']) assert.equal(readRequiredDate(value), null);
});
