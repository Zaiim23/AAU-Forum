'use strict';

const CONTENT_LIMITS = Object.freeze({
  username: 100,
  semester: 100,
  bio: 500,
  postTitle: 200,
  postDescription: 10000,
  maxPostsPerUser: 500,
  commentText: 1000,
  maxCommentsPerItem: 500,
  maxTagsPerItem: 10,
  tagLength: 50,
  maxTagTotalLength: 250,
  eventTitle: 200,
  eventDescription: 10000,
  eventLocation: 500,
  maxEventsPerUser: 200,
  maxAttendingPerEvent: 1000,
  pollTitle: 200,
  pollDescription: 5000,
  pollOption: 200,
  maxPollOptions: 50,
  maxPollTotalLength: 5000,
  maxPollsPerUser: 200,
  maxVotesPerPoll: 1000,
  messageText: 5000,
  maxMessagesPerConversation: 1000,
  maxConversationsPerUser: 100
});

function readRequiredText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const checked = value.trim();
  if (checked.length === 0 || checked.length > maxLength) return null;
  return checked;
}

function readOptionalText(value, maxLength) {
  if (value === undefined || value === '') return '';
  if (value === null || typeof value !== 'string') return null;
  const checked = value.trim();
  if (checked.length > maxLength) return null;
  return checked;
}

function readTags(value) {
  if (value === undefined || value === null || value === '') return [];
  if (typeof value !== 'string') return null;

  const tags = value
    .split(',')
    .map(tag => tag.trim().toLowerCase())
    .filter(Boolean);

  if (tags.length > CONTENT_LIMITS.maxTagsPerItem) return null;
  if (tags.some(tag => tag.length > CONTENT_LIMITS.tagLength)) return null;
  if (tags.reduce((total, tag) => total + tag.length, 0) > CONTENT_LIMITS.maxTagTotalLength) return null;
  return tags;
}

function readPollOptions(value) {
  if (typeof value !== 'string') return null;
  const options = value
    .split(',')
    .map(option => option.trim())
    .filter(Boolean);

  if (options.length > CONTENT_LIMITS.maxPollOptions) return null;
  if (options.some(option => option.length > CONTENT_LIMITS.pollOption)) return null;
  if (options.reduce((total, option) => total + option.length, 0) > CONTENT_LIMITS.maxPollTotalLength) return null;
  return options;
}

function daysInMonth(year, month) {
  if (month === 2) {
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leapYear ? 29 : 28;
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] || 0;
}

function readRequiredDate(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.trim() !== value) return null;

  const calendarDate = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!calendarDate) return null;
  const year = Number(calendarDate[1]);
  const month = Number(calendarDate[2]);
  const day = Number(calendarDate[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;

  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? value : null;
}

module.exports = {
  CONTENT_LIMITS,
  readRequiredText,
  readOptionalText,
  readTags,
  readPollOptions,
  readRequiredDate
};
