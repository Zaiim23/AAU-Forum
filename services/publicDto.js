'use strict';

const { safeLocalUrl } = require('../public/js/safeNavigation');

const DEFAULT_PROFILE_IMAGE = '/images/default.png';

function read(value, key) {
  try { return value?.[key]; }
  catch { return undefined; }
}

function plainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  try { return typeof value.toObject === 'function' ? value.toObject() : value; }
  catch { return value; }
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function idText(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return '';
  try { return value.toString(); }
  catch { return ''; }
}

function objectId(value) {
  const id = idText(read(value, '_id') ?? read(value, 'id'));
  return id;
}

function list(value, serializer) {
  return Array.isArray(value) ? value.map(item => serializer(item)) : [];
}

function compactList(value, serializer) {
  return list(value, serializer).filter(item => item !== null);
}

function timestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') return value;
  return null;
}

function toPublicUser(user) {
  if (Array.isArray(user)) return user.map(item => toPublicUser(item));
  if (user === null || typeof user !== 'object') return null;

  const source = plainObject(user) || {};
  const id = objectId(source);
  const username = text(read(source, 'username')) || text(read(source, 'name')) || text(read(source, 'displayName'));

  return {
    _id: id,
    username,
    semester: text(read(source, 'semester')),
    bio: text(read(source, 'bio')),
    // Legacy database values and caller-supplied replacements are never rendered.
    profilePic: DEFAULT_PROFILE_IMAGE
  };
}

function toPublicComment(comment) {
  if (Array.isArray(comment)) return comment.map(item => toPublicComment(item));
  if (comment === null || typeof comment !== 'object') return null;

  const source = plainObject(comment) || {};
  return {
    _id: idText(read(source, '_id') ?? read(source, 'id')),
    user: toPublicUser(read(source, 'user') ?? read(source, 'author') ?? read(source, 'sender')),
    text: text(read(source, 'text')),
    createdAt: timestamp(read(source, 'createdAt')),
    updatedAt: timestamp(read(source, 'updatedAt'))
  };
}

function toPublicMessage(message) {
  if (Array.isArray(message)) return message.map(item => toPublicMessage(item));
  if (message === null || typeof message !== 'object') return null;

  const source = plainObject(message) || {};
  return {
    _id: idText(read(source, '_id') ?? read(source, 'id')),
    sender: toPublicUser(read(source, 'sender') ?? read(source, 'user') ?? read(source, 'author')),
    text: text(read(source, 'text')),
    createdAt: timestamp(read(source, 'createdAt'))
  };
}

function toPublicConversation(conversation) {
  if (Array.isArray(conversation)) return conversation.map(item => toPublicConversation(item));
  if (conversation === null || typeof conversation !== 'object') return null;

  const source = plainObject(conversation) || {};
  const conversationId = idText(read(source, '_id') ?? read(source, 'id'));
  return {
    _id: conversationId,
    participants: list(read(source, 'participants'), participant => toPublicUser(participant)),
    messages: list(read(source, 'messages'), message => toPublicMessage(message)).filter(item => item !== null),
    createdAt: timestamp(read(source, 'createdAt')),
    updatedAt: timestamp(read(source, 'updatedAt'))
  };
}

function toPublicPost(post) {
  if (Array.isArray(post)) return post.map(item => toPublicPost(item));
  if (post === null || typeof post !== 'object') return null;

  const source = plainObject(post) || {};
  return {
    _id: idText(read(source, '_id') ?? read(source, 'id')),
    userId: toPublicUser(read(source, 'userId') ?? read(source, 'user') ?? read(source, 'author')) || idText(read(source, 'userId')),
    title: text(read(source, 'title')),
    description: text(read(source, 'description')),
    tags: list(read(source, 'tags'), tag => typeof tag === 'string' ? tag : null).filter(tag => tag !== null),
    comments: list(read(source, 'comments'), comment => toPublicComment(comment)).filter(item => item !== null),
    createdAt: timestamp(read(source, 'createdAt')),
    updatedAt: timestamp(read(source, 'updatedAt'))
  };
}

function toPublicEvent(event) {
  if (Array.isArray(event)) return event.map(item => toPublicEvent(item));
  if (event === null || typeof event !== 'object') return null;

  const source = plainObject(event) || {};
  return {
    _id: idText(read(source, '_id') ?? read(source, 'id')),
    userId: toPublicUser(read(source, 'userId') ?? read(source, 'user') ?? read(source, 'author')),
    picture: typeof read(source, 'picture') === 'string' ? read(source, 'picture') : null,
    title: text(read(source, 'title')),
    description: text(read(source, 'description')),
    tags: list(read(source, 'tags'), tag => typeof tag === 'string' ? tag : null).filter(tag => tag !== null),
    dateFor: timestamp(read(source, 'dateFor')),
    location: text(read(source, 'location')),
    attending: compactList(read(source, 'attending'), attendee => toPublicUser(attendee)),
    comments: list(read(source, 'comments'), comment => toPublicComment(comment)).filter(item => item !== null),
    createdAt: timestamp(read(source, 'createdAt')),
    updatedAt: timestamp(read(source, 'updatedAt'))
  };
}

function toPublicPoll(poll) {
  if (Array.isArray(poll)) return poll.map(item => toPublicPoll(item));
  if (poll === null || typeof poll !== 'object') return null;

  const source = plainObject(poll) || {};
  const answers = Array.isArray(read(source, 'answers')) ? read(source, 'answers') : [];
  return {
    _id: idText(read(source, '_id') ?? read(source, 'id')),
    userId: toPublicUser(read(source, 'userId') ?? read(source, 'user') ?? read(source, 'author')),
    title: text(read(source, 'title')),
    description: text(read(source, 'description')),
    tags: list(read(source, 'tags'), tag => typeof tag === 'string' ? tag : null).filter(tag => tag !== null),
    dateFor: timestamp(read(source, 'dateFor')),
    answers: answers.map(answer => {
      const answerSource = plainObject(answer) || {};
      return {
        _id: idText(read(answerSource, '_id') ?? read(answerSource, 'id')),
        answer: text(read(answerSource, 'answer')),
        answered: compactList(read(answerSource, 'answered'), attendee => toPublicUser(attendee))
      };
    }),
    createdAt: timestamp(read(source, 'createdAt')),
    updatedAt: timestamp(read(source, 'updatedAt'))
  };
}

function toPublicNotification(notification) {
  if (Array.isArray(notification)) return notification.map(item => toPublicNotification(item));
  if (notification === null || typeof notification !== 'object') return null;

  const source = plainObject(notification) || {};
  const link = safeLocalUrl(read(source, 'link')) || '#';
  const result = {
    id: idText(read(source, 'id') ?? read(source, '_id')),
    type: text(read(source, 'type')),
    text: text(read(source, 'text')),
    link,
    createdAt: timestamp(read(source, 'createdAt'))
  };
  if (read(source, 'count') !== undefined) {
    const count = read(source, 'count');
    if (Number.isSafeInteger(count) && count >= 0) result.count = count;
  }
  return result;
}

module.exports = {
  DEFAULT_PROFILE_IMAGE,
  toPublicUser,
  toPublicComment,
  toPublicMessage,
  toPublicConversation,
  toPublicPost,
  toPublicEvent,
  toPublicPoll,
  toPublicNotification
};
