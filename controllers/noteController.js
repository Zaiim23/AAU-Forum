const mongoose = require('mongoose');
const { tPost, dbUser, Conversation, Event, Poll } = require('../models/noteModel');
const { destroySession } = require('../services/sessionService');
const { isValidEmailAddress, normalizeEmail } = require('./emailOtpController');
const { safeLocalUrl } = require('../public/js/safeNavigation');
const { removeUploadedFile } = require('../services/secureImageUpload');
const { logSafeError } = require('../services/safeLogging');
const { canonicalObjectId, isValidObjectIdString } = require('../services/objectIdValidation');
const {
  CONTENT_LIMITS,
  readOptionalText,
  readPollOptions,
  readRequiredDate,
  readRequiredText,
  readTags
} = require('../services/contentLimits');
const {
  toPublicComment,
  toPublicConversation,
  toPublicEvent,
  toPublicMessage,
  toPublicNotification,
  toPublicPoll,
  toPublicPost,
  toPublicUser
} = require('../services/publicDto');

function renderedInputText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function scheduleRegistrationOtp(emailOtpService, emailNormalized) {
  void Promise.resolve()
    .then(() => emailOtpService.requestOtp(emailNormalized))
    .catch(error => {
      // Account remains unverified and OTP is not invalidated; safe generic response only.
      logSafeError('Registration OTP request failed', error);
    });
}

function wantsJson(req) {
  return req.headers.accept?.includes('application/json') || req.headers['x-requested-with'] === 'XMLHttpRequest';
}

function sendResult(req, res, payload, redirect) {
  const safePayload = {};
  const source = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const hasOwn = name => Object.prototype.hasOwnProperty.call(source, name);

  if (hasOwn('ok') && typeof source.ok === 'boolean') safePayload.ok = source.ok;
  if (hasOwn('postId')) {
    const postId = canonicalObjectId(source.postId);
    if (postId !== null) safePayload.postId = postId;
  }
  if (hasOwn('attending') && Number.isSafeInteger(source.attending) && source.attending >= 0) safePayload.attending = source.attending;
  if (hasOwn('attendingSelf') && typeof source.attendingSelf === 'boolean') safePayload.attendingSelf = source.attendingSelf;
  if (hasOwn('total') && Number.isSafeInteger(source.total) && source.total >= 0) safePayload.total = source.total;
  if (hasOwn('error') && typeof source.error === 'string') safePayload.error = source.error;
  if (hasOwn('comment')) safePayload.comment = toPublicComment(source.comment);
  if (hasOwn('message')) safePayload.message = toPublicMessage(source.message);
  if (hasOwn('user')) safePayload.user = toPublicUser(source.user);
  if (hasOwn('sender')) safePayload.sender = toPublicUser(source.sender);
  if (hasOwn('recipient')) safePayload.recipient = toPublicUser(source.recipient);
  if (hasOwn('participants')) {
    safePayload.participants = (Array.isArray(source.participants) ? source.participants : [])
      .map(participant => toPublicUser(participant));
  }
  if (hasOwn('users')) {
    safePayload.users = (Array.isArray(source.users) ? source.users : [])
      .map(user => toPublicUser(user))
      .filter(user => user !== null);
  }

  if (wantsJson(req)) return res.json(safePayload);
  return res.redirect(safeLocalUrl(redirect) || '/');
}

exports.sendResult = sendResult;

function addNotification(req, io, userId, notification) {
  if (!userId || userId.toString() === req.user?._id?.toString()) return;
  const recipientId = userId.toString();
  const notifications = req.app.get('notifications');
  const existing = (notifications.get(recipientId) || [])
    .map(item => toPublicNotification(item))
    .filter(item => item !== null);
  const item = toPublicNotification({
    id: new mongoose.Types.ObjectId().toString(),
    createdAt: new Date(),
    type: '',
    text: '',
    link: '#',
    ...notification
  });
  if (!item) return;
  const list = [item, ...existing].slice(0, 20);
  notifications.set(recipientId, list);
  req.app.get('notificationCounts').set(recipientId, list.length);
  io.to(`user:${recipientId}`).emit('notification:new', toPublicNotification({ ...item, count: list.length }));
}

function emitCount(io, room, event, id, count) {
  io.to(room).emit(event, { id: id.toString(), count });
}

async function loadPosts() {
  return tPost.find().sort({ createdAt: -1 }).populate('userId').populate('comments.user');
}

async function loadEvents() {
  return Event.find().populate('userId').populate('attending').populate('comments.user').sort({ dateFor: 1 });
}

async function loadPolls() {
  return Poll.find().populate('userId').populate('answers.answered').sort({ dateFor: -1 });
}

exports.showLogin = (req, res) => res.render('login', { error: null });
exports.showRegister = (req, res) => res.render('createAcc', { error: null, form: {} });
exports.showCreatePost = (req, res) => res.render('createTPost', { error: null });
exports.showCreateEvent = (req, res) => res.render('createEvent', { error: null });
exports.showCreatePoll = (req, res) => res.render('createPoll', { error: null });

exports.getHome = async (req, res) => {
  try {
    res.render('index', { posts: (await loadPosts()).map(post => toPublicPost(post)).filter(post => post !== null) });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load posts.' });
  }
};

exports.getMyPosts = async (req, res) => {
  try {
    const posts = (await loadPosts())
      .filter(post => post.userId?._id.toString() === req.user._id.toString())
      .map(post => toPublicPost(post))
      .filter(post => post !== null);
    res.render('MyPosts', { posts });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load your posts.' });
  }
};

exports.getSinglePost = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.redirect('/');
    const post = await tPost.findById(req.params.id).populate('userId').populate('comments.user');
    if (!post) return res.redirect('/');
    res.render('post', { post: toPublicPost(post) });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load this post.' });
  }
};

exports.getEvents = async (req, res) => {
  try {
    res.render('events', { events: (await loadEvents()).map(event => toPublicEvent(event)).filter(event => event !== null) });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load events.' });
  }
};

exports.getSingleEvent = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.redirect('/Events');
    const event = await Event.findById(req.params.id).populate('userId').populate('attending').populate('comments.user');
    if (!event) return res.redirect('/Events');
    res.render('event', { event: toPublicEvent(event) });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load this event.' });
  }
};

exports.getPolls = async (req, res) => {
  try {
    const polls = await loadPolls();
    const now = new Date();
    const activePolls = polls
      .filter(poll => new Date(poll.dateFor) >= now)
      .map(poll => toPublicPoll(poll))
      .filter(poll => poll !== null);
    const previousPolls = polls
      .filter(poll => new Date(poll.dateFor) < now)
      .sort((a, b) => new Date(a.dateFor) - new Date(b.dateFor))
      .map(poll => toPublicPoll(poll))
      .filter(poll => poll !== null);
    res.render('Polls', { activePolls, previousPolls });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load polls.' });
  }
};

exports.createUser = async (req, res) => {
  try {
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email : '';
    const username = readRequiredText(req.body?.username, CONTENT_LIMITS.username);
    const semester = readRequiredText(req.body?.semester, CONTENT_LIMITS.semester);
    const form = { email: rawEmail.trim(), username: renderedInputText(req.body?.username), semester: renderedInputText(req.body?.semester) };

    if (!isValidEmailAddress(rawEmail) || username === null || semester === null) {
      return res.status(400).render('createAcc', { error: 'A valid email, name, and semester are required.', form });
    }

    const emailNormalized = normalizeEmail(rawEmail);
    const userModel = req.app.get('userModel') || dbUser;
    const emailOtpService = req.app.get('emailOtpService');

    if (!userModel || typeof userModel.create !== 'function') {
      return res.status(503).render('error', { error: 'Unable to create your account. Please try again later.' });
    }
    if (!emailOtpService || typeof emailOtpService.requestOtp !== 'function') {
      return res.status(503).render('error', { error: 'Unable to create your account. Please try again later.' });
    }

    // Generic duplicate handling: do not reveal existence/verification and do not alter or re-notify existing accounts.
    let duplicate = false;
    if (typeof userModel.exists === 'function') duplicate = Boolean(await userModel.exists({ emailNormalized }));
    else if (typeof userModel.findOne === 'function') duplicate = Boolean(await userModel.findOne({ emailNormalized }));

    if (!duplicate) {
      let created;
      try {
        created = await userModel.create({
          emailNormalized,
          emailVerified: false,
          emailVerifiedAt: null,
          sessionVersion: 0,
          username,
          semester,
          profilePic: '/images/default.png',
          bio: ''
        });
      } catch (error) {
        if (error && error.code === 11000) duplicate = true;
        else throw error;
      }

      // Persist the unverified account before requesting any OTP. Registration never establishes a session.
      if (!duplicate) scheduleRegistrationOtp(emailOtpService, emailNormalized);
    }

    // Same generic response for created and duplicate accounts; no account-existence disclosure.
    return res.status(202).render('createAcc', {
      error: null,
      success: 'Registration initiated. If a verification code can be sent, check your email.',
      form
    });
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(202).render('createAcc', {
        error: null,
        success: 'Registration initiated. If a verification code can be sent, check your email.',
        form: { email: String(req.body?.email || '').trim(), username: String(req.body?.username || '').trim(), semester: String(req.body?.semester || '').trim() }
      });
    }
    logSafeError('Registration failed', error);
    return res.status(500).render('error', { error: 'Unable to create your account. Please try again later.' });
  }
};

exports.settingsPage = (req, res) => res.render('settings', { error: null, success: null });

exports.updateSettings = async (req, res) => {
  try {
    const username = readRequiredText(req.body?.username, CONTENT_LIMITS.username);
    const semester = readRequiredText(req.body?.semester, CONTENT_LIMITS.semester);
    const bio = readOptionalText(req.body?.bio, CONTENT_LIMITS.bio);
    if (username === null || semester === null || bio === null) {
      return res.status(400).render('settings', { error: 'Name and role are required.', success: null });
    }
    const update = { username, semester, bio };
    const user = await dbUser.findByIdAndUpdate(req.user._id, update, { new: true, runValidators: true });
    // Keep new minimal authenticated sessions minimal; req.user receives the freshly loaded profile.
    req.user = user;
    res.locals.currentUser = toPublicUser(user);
    res.render('settings', { error: null, success: 'Your settings have been updated.' });
  } catch (error) {
    res.status(500).render('settings', { error: 'Unable to update your settings.', success: null });
  }
};

exports.createTPost = async (req, res) => {
  try {
    const title = readRequiredText(req.body?.title, CONTENT_LIMITS.postTitle);
    const description = readRequiredText(req.body?.description, CONTENT_LIMITS.postDescription);
    const tags = readTags(req.body?.tags);
    if (title === null || description === null || tags === null) throw new Error('Invalid post content.');

    const userId = canonicalObjectId(req.user._id);
    if (!userId) throw new Error('Invalid user identity.');
    const postCount = await tPost.countDocuments({ userId });
    if (postCount >= CONTENT_LIMITS.maxPostsPerUser) throw new Error('Post quota exceeded.');

    const post = await tPost.create({ userId: req.user._id, title, description, tags });
    sendResult(req, res, { ok: true, postId: post._id }, '/');
  } catch (error) {
    res.status(400).render('createTPost', { error: 'Please provide a title and description.' });
  }
};

exports.createEvent = async (req, res) => {
  const rejectEvent = async () => {
    await removeUploadedFile(req);
    return res.status(400).render('createEvent', { error: 'Please complete all event fields.' });
  };

  try {
    const title = readRequiredText(req.body?.title, CONTENT_LIMITS.eventTitle);
    const description = readRequiredText(req.body?.description, CONTENT_LIMITS.eventDescription);
    const tags = readTags(req.body?.tags);
    const dateFor = readRequiredDate(req.body?.dateFor);
    const location = readRequiredText(req.body?.location, CONTENT_LIMITS.eventLocation);
    if (title === null || description === null || tags === null || dateFor === null || location === null) return rejectEvent();

    const userId = canonicalObjectId(req.user._id);
    if (!userId) return rejectEvent();

    const eventCount = await Event.countDocuments({ userId });
    if (eventCount >= CONTENT_LIMITS.maxEventsPerUser) return rejectEvent();

    await Event.create({
      userId: req.user._id,
      picture: req.file ? `/uploads/${req.file.filename}` : null,
      title,
      description,
      tags,
      dateFor,
      location,
      attending: []
    });
    res.redirect('/Events');
    return undefined;
  } catch (error) {
    return rejectEvent();
  }
};

exports.addPoll = async (req, res) => {
  try {
    const title = readRequiredText(req.body?.title, CONTENT_LIMITS.pollTitle);
    const description = readOptionalText(req.body?.description, CONTENT_LIMITS.pollDescription);
    const tags = readTags(req.body?.tags);
    const dateFor = readRequiredDate(req.body?.dateFor);
    const options = readPollOptions(req.body?.options);
    if (title === null || description === null || tags === null || dateFor === null || options === null) {
      return res.status(400).render('createPoll', { error: 'Please complete all poll fields.' });
    }
    if (options.length < 2) return res.status(400).render('createPoll', { error: 'Add at least two poll options.' });

    const userId = canonicalObjectId(req.user._id);
    if (!userId) throw new Error('Invalid user identity.');
    const pollCount = await Poll.countDocuments({ userId });
    if (pollCount >= CONTENT_LIMITS.maxPollsPerUser) throw new Error('Poll quota exceeded.');

    await Poll.create({
      userId: req.user._id,
      title,
      description,
      tags,
      dateFor,
      answers: options.map(answer => ({ answer, answered: [] }))
    });
    res.redirect('/Polls');
  } catch (error) {
    res.status(400).render('createPoll', { error: 'Please complete all poll fields.' });
  }
};

exports.createConversation = async (req, res) => {
  try {
    const user1 = canonicalObjectId(req.user._id);
    const user2 = canonicalObjectId(req.body.user2);
    if (!user1 || !user2 || typeof req.body.user2 !== 'string' || user1 === user2) return res.redirect('/Messages');
    const existing = await Conversation.findOne({ participants: { $all: [user1, user2], $size: 2 } });
    if (existing) return res.redirect(`/Messages/${existing._id}`);

    const conversationCount = await Conversation.countDocuments({ participants: user1 });
    if (conversationCount >= CONTENT_LIMITS.maxConversationsPerUser) return res.redirect('/Messages');

    const conversation = await Conversation.create({ participants: [user1, user2], messages: [] });
    res.redirect(`/Messages/${conversation._id}`);
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to start this conversation.' });
  }
};

async function conversationData(userId, conversationId) {
  if (conversationId !== undefined && !isValidObjectIdString(conversationId)) return { conversations: [], conversation: null };

  const conversations = await Conversation.find({ participants: userId }).populate('participants').populate('messages.sender');
  conversations.forEach(conversation => conversation.messages.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)));
  conversations.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  const conversation = conversationId ? await Conversation.findOne({ _id: conversationId, participants: userId }).populate('participants').populate('messages.sender') : null;
  return {
    conversations: conversations.map(item => toPublicConversation(item)).filter(item => item !== null),
    conversation: conversation ? toPublicConversation(conversation) : null
  };
}

exports.messagesPage = async (req, res) => {
  try {
    const data = await conversationData(req.user._id);
    const users = (await dbUser.find().sort({ username: 1 }))
      .map(user => toPublicUser(user))
      .filter(user => user !== null);
    res.render('Messages', { users, ...data, error: null });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load messages.' });
  }
};

exports.getMessages = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.conversationId)) return res.redirect('/Messages');
    const data = await conversationData(req.user._id, req.params.conversationId);
    if (!data.conversation) return res.redirect('/Messages');
    const users = (await dbUser.find().sort({ username: 1 }))
      .map(user => toPublicUser(user))
      .filter(user => user !== null);
    res.render('Messages', { users, ...data, error: null });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load this conversation.' });
  }
};

exports.sendMessages = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.body?.conversationId)) return sendResult(req, res, { ok: false }, '/Messages');
    if (typeof req.body?.text !== 'string') return sendResult(req, res, { ok: false }, '/Messages');
    const text = req.body.text.trim();
    if (!text || text.length > CONTENT_LIMITS.messageText) return sendResult(req, res, { ok: false }, '/Messages');

    const conversation = await Conversation.findOne({ _id: req.body.conversationId, participants: req.user._id });
    if (!conversation) return sendResult(req, res, { ok: false }, '/Messages');
    const currentMessages = Array.isArray(conversation.messages) ? conversation.messages : [];
    if (currentMessages.length >= CONTENT_LIMITS.maxMessagesPerConversation) return sendResult(req, res, { ok: false }, '/Messages');

    conversation.messages.push({ sender: req.user._id, text });
    await conversation.save();
    const message = conversation.messages[conversation.messages.length - 1];
    const populated = await Conversation.findById(conversation._id).populate('messages.sender');
    const populatedMessages = populated?.messages || [];
    const liveMessage = toPublicMessage(populatedMessages[populatedMessages.length - 1]);
    const io = req.app.get('io');
    io.to(`conversation:${conversation._id}`).emit('message:new', { conversationId: conversation._id.toString(), message: liveMessage });
    const recipient = conversation.participants.find(id => id?.toString() !== req.user._id.toString());
    addNotification(req, io, recipient, { type: 'message', text: `${req.user.username} sent you a message.`, link: `/Messages/${conversation._id}` });
    sendResult(req, res, { ok: true, message: liveMessage }, `/Messages/${conversation._id}`);
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to send your message.' });
  }
};

const COMMENT_PROJECTION = { userId: 1 };

// Capacity is evaluated by MongoDB in the same atomic update as the append.
// A missing legacy field is created by $push; a legacy null field is repaired
// by one guarded atomic $set before retrying, because $push cannot append to null.
function commentAddFilter(itemId) {
  return {
    _id: itemId,
    $or: [
      {
        comments: { $type: 'array' },
        // $cond/$isArray keeps the expression safe even if the query engine
        // evaluates it against a legacy null/non-array value.
        $expr: {
          $lt: [
            { $cond: [{ $isArray: '$comments' }, { $size: '$comments' }, 0] },
            CONTENT_LIMITS.maxCommentsPerItem
          ]
        }
      },
      { comments: { $exists: false } }
    ]
  };
}

function newComment(userId, text) {
  const createdAt = new Date();
  return {
    _id: new mongoose.Types.ObjectId(),
    user: userId,
    text,
    createdAt,
    updatedAt: createdAt
  };
}

async function addAtomicComment(Model, itemId, userId, text) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const comment = newComment(userId, text);
    const updated = await Model.findOneAndUpdate(
      commentAddFilter(itemId),
      { $push: { comments: comment } },
      { returnDocument: 'after', projection: COMMENT_PROJECTION, runValidators: true }
    );
    if (updated) return { status: 'updated', item: updated, comment };

    // No atomic match: distinguish missing, legacy null and full with a
    // read-only check. This snapshot never decides whether the write is allowed.
    const current = await Model.findOne({ _id: itemId }, { comments: 1, userId: 1 });
    if (!current) return { status: 'missing' };

    if (current.comments === null || current.comments === undefined) {
      const repaired = await Model.findOneAndUpdate(
        { _id: itemId, comments: null },
        { $set: { comments: [comment] } },
        { returnDocument: 'after', projection: COMMENT_PROJECTION, runValidators: true }
      );
      if (repaired) return { status: 'updated', item: repaired, comment };
      continue; // Another request changed the legacy value; retry the atomic add once.
    }

    if (Array.isArray(current.comments) && current.comments.length < CONTENT_LIMITS.maxCommentsPerItem) {
      continue; // A concurrent removal freed a slot; retry the atomic append once.
    }

    return { status: 'full' };
  }

  return { status: 'full' };
}

exports.addComment = async (req, res) => {
  try {
    const Model = req.body.itemType === 'event' ? Event : req.body.itemType === 'post' ? tPost : null;
    if (!Model) return res.redirect('/');
    const redirectTo = safeLocalUrl(req.body.redirectTo) || '/';
    const userId = canonicalObjectId(req.user?._id);
    if (!userId) return res.redirect(redirectTo);
    if (!isValidObjectIdString(req.body.itemId)) return res.redirect(redirectTo);
    if (typeof req.body.text !== 'string') return res.redirect(redirectTo);
    const text = req.body.text.trim();
    if (!text || text.length > CONTENT_LIMITS.commentText) return res.redirect(redirectTo);
    const itemId = canonicalObjectId(req.body.itemId);
    if (!itemId) return res.redirect(redirectTo);

    const result = await addAtomicComment(Model, itemId, userId, text);
    if (result.status !== 'updated') return res.redirect(redirectTo);

    const populated = await Model.findById(itemId).populate('comments.user');
    const populatedComments = Array.isArray(populated?.comments) ? populated.comments : [];
    const commentId = result.comment._id.toString();
    const populatedComment = populatedComments.find(item => item?._id?.toString() === commentId);
    if (!populatedComment) return sendResult(req, res, { ok: false }, redirectTo);
    const comment = toPublicComment(populatedComment);
    const io = req.app.get('io');
    io.to(`${req.body.itemType}:${itemId}`).emit('comment:new', { itemId: itemId.toString(), comment });
    addNotification(req, io, result.item.userId, { type: 'comment', text: `${req.user.username} commented on your ${req.body.itemType}.`, link: redirectTo });
    sendResult(req, res, { ok: true, comment }, redirectTo);
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to add your comment.' });
  }
};

exports.deleteComment = async (req, res) => {
  try {
    const Model = req.body.itemType === 'event' ? Event : req.body.itemType === 'post' ? tPost : null;
    if (!Model) return res.status(400).send('Invalid item type');
    const redirectTo = safeLocalUrl(req.body.redirectTo) || '/';
    if (!isValidObjectIdString(req.body.itemId) || !isValidObjectIdString(req.body.commentId)) return res.redirect(redirectTo);
    const item = await Model.findById(req.body.itemId);
    const comment = item?.comments.id(req.body.commentId);
    if (!comment) return res.redirect(redirectTo);
    if (comment.user.toString() !== req.user._id.toString()) return res.status(403).send('Not allowed');
    comment.deleteOne();
    await item.save();
    sendResult(req, res, { ok: true }, redirectTo);
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to delete this comment.' });
  }
};

exports.logout = async (req, res) => {
  try {
    await destroySession(req, res, { secure: process.env.NODE_ENV === 'production' });
    return res.redirect('/login');
  } catch {
    return res.status(500).render('error', { error: 'Unable to log out.' });
  }
};

exports.getProfile = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.status(400).render('error', { error: 'User profile not found.' });
    const user = await dbUser.findById(req.params.id);
    if (!user) return res.status(404).render('error', { error: 'User profile not found.' });
    const [posts, events, polls] = await Promise.all([
      tPost.find({ userId: user._id }).sort({ createdAt: -1 }),
      Event.find({ userId: user._id }).sort({ dateFor: -1 }),
      Poll.find({ userId: user._id }).sort({ createdAt: -1 })
    ]);
    res.render('profile', {
      profileUser: toPublicUser(user),
      posts: posts.map(post => toPublicPost(post)).filter(post => post !== null),
      events: events.map(event => toPublicEvent(event)).filter(event => event !== null),
      polls: polls.map(poll => toPublicPoll(poll)).filter(poll => poll !== null)
    });
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to load this profile.' });
  }
};

exports.deleteEvent = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.redirect('/Events');
    await Event.findOneAndDelete({ _id: req.params.id, userId: req.user._id });
    res.redirect('/Events');
  } catch (error) { res.status(500).render('error', { error: 'Unable to delete this event.' }); }
};

exports.deletePoll = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.redirect('/Polls');
    await Poll.findOneAndDelete({ _id: req.params.id, userId: req.user._id });
    res.redirect('/Polls');
  } catch (error) { res.status(500).render('error', { error: 'Unable to delete this poll.' }); }
};

exports.deleteNote = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.redirect('/MyPosts');
    const post = await tPost.findOne({ _id: req.params.id, userId: req.user._id });
    if (post) await post.deleteOne();
    res.redirect('/MyPosts');
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to delete this post.' });
  }
};

const ATTENDANCE_PROJECTION = { attending: 1, userId: 1 };

// Membership and capacity are evaluated by MongoDB in the same atomic update.
// An existing attendee always matches, so repeating attend is a no-op even at
// capacity; a new attendee matches only while the stored array has room.
function attendanceAddFilter(eventId, userId) {
  return {
    _id: eventId,
    $or: [
      { attending: userId },
      {
        attending: { $type: 'array' },
        // $cond/$isArray keeps the expression safe even if the query engine
        // evaluates it against a legacy null/non-array value.
        $expr: {
          $lt: [
            { $cond: [{ $isArray: '$attending' }, { $size: '$attending' }, 0] },
            CONTENT_LIMITS.maxAttendingPerEvent
          ]
        }
      },
      { attending: { $exists: false } }
    ]
  };
}

function attendanceCount(event) {
  return Array.isArray(event?.attending) ? event.attending.length : 0;
}

function attendanceState(event, userId) {
  const attendees = Array.isArray(event?.attending) ? event.attending : [];
  return {
    count: attendees.length,
    includesUser: attendees.some(attendee => attendee?.toString() === userId.toString())
  };
}

async function addAtomicAttendance(eventId, userId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await Event.findOneAndUpdate(
      attendanceAddFilter(eventId, userId),
      { $addToSet: { attending: userId } },
      { returnDocument: 'before', projection: ATTENDANCE_PROJECTION }
    );

    if (before) {
      // The filter above is authoritative for membership/capacity. The pre-image
      // is used only to report the resulting count and to avoid re-notifying on
      // an idempotent repeat; it never decides whether the write is allowed.
      const state = attendanceState(before, userId);
      return {
        status: 'updated',
        // $addToSet inserted only when the pre-image did not already contain the user.
        count: state.count + (state.includesUser ? 0 : 1),
        added: !state.includesUser,
        event: before
      };
    }

    // No atomic match: distinguish missing, legacy null and full with a read-only
    // check. This snapshot never decides the write itself.
    const current = await Event.findOne({ _id: eventId }, { attending: 1, userId: 1 });
    if (!current) return { status: 'missing' };

    if (current.attending === null || current.attending === undefined) {
      // $addToSet cannot operate on a legacy null field. Initialising the array is
      // one guarded atomic update; the actual membership add is still a set-add.
      const repaired = await Event.findOneAndUpdate(
        { _id: eventId, attending: null },
        { $set: { attending: [userId] } },
        { returnDocument: 'after', projection: ATTENDANCE_PROJECTION }
      );
      if (repaired) return { status: 'updated', count: 1, added: true, event: repaired };
      continue; // Another request changed the legacy value; retry the atomic add once.
    }

    return { status: 'full' };
  }

  return { status: 'full' };
}

async function removeAtomicAttendance(eventId, userId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const after = await Event.findOneAndUpdate(
      { _id: eventId, attending: { $type: 'array' } },
      { $pull: { attending: userId } },
      { returnDocument: 'after', projection: { attending: 1 } }
    );

    if (after) return { status: 'updated', count: attendanceCount(after) };

    const current = await Event.findOne({ _id: eventId }, { attending: 1 });
    if (!current) return { status: 'missing' };
    if (Array.isArray(current.attending)) {
      if (current.attending.length === 0) return { status: 'updated', count: 0 };
      continue; // Raced with an attend; retry the atomic pull.
    }
    // Missing or legacy null attendance: the user is already absent.
    return { status: 'updated', count: 0 };
  }

  const current = await Event.findOne({ _id: eventId }, { attending: 1 });
  if (!current) return { status: 'missing' };
  return { status: 'updated', count: attendanceCount(current) };
}

exports.attendEvent = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.redirect('/Events');

    // Explicit desired state; toggle semantics are intentionally removed.
    const action = req.body?.action;
    if (action !== 'attend' && action !== 'leave') return res.status(400).send('Invalid attendance action.');

    const eventId = canonicalObjectId(req.params.id);
    const userId = canonicalObjectId(req.user._id);
    if (!eventId || !userId) return res.redirect('/Events');

    const result = action === 'attend'
      ? await addAtomicAttendance(eventId, userId)
      : await removeAtomicAttendance(eventId, userId);

    if (result.status === 'missing') return res.redirect('/Events');
    if (result.status === 'full') return sendResult(req, res, { ok: false }, '/Events');

    const io = req.app.get('io');
    if (io) {
      emitCount(io, `event:${eventId}`, 'event:attendance', eventId, result.count);
      if (action === 'attend' && result.added && result.count % 10 === 0 && result.event) {
        addNotification(req, io, result.event.userId, { type: 'event', text: `${result.count} people are attending your event.`, link: `/Events/${eventId}` });
      }
    }

    return sendResult(req, res, { ok: true, attending: result.count, attendingSelf: action === 'attend' }, req.get('Referrer') || '/Events');
  } catch (error) {
    return res.status(500).render('error', { error: 'Unable to update attendance.' });
  }
};

const POLL_VOTE_PROJECTION = { answers: 1, userId: 1 };

// Poll membership and total capacity are evaluated by MongoDB in the same
// atomic write as the vote replacement. Missing/null legacy answered fields
// count as zero and are normalized to arrays by the update pipeline.
function arrayOrEmpty(value) {
  return { $cond: [{ $isArray: value }, value, []] };
}

function pollVoteCountExpression() {
  return {
    $sum: {
      $map: {
        input: '$answers',
        as: 'answer',
        in: { $size: arrayOrEmpty('$$answer.answered') }
      }
    }
  };
}

function pollVoteFilter(pollId, answerId, userId, now) {
  return {
    _id: pollId,
    dateFor: { $gte: now },
    answers: { $type: 'array' },
    'answers._id': answerId,
    $or: [
      // An existing voter may always change or repeat their choice, including
      // at capacity: replacing one vote cannot increase the total.
      { 'answers.answered': userId },
      {
        $expr: {
          $lt: [pollVoteCountExpression(), CONTENT_LIMITS.maxVotesPerPoll]
        }
      }
    ]
  };
}

function pollVotePipeline(userId, answerId, updatedAt) {
  return [
    {
      // One stage removes every existing vote by this user, normalizes legacy
      // missing/null arrays, and appends exactly one vote to the selected answer.
      $set: {
        answers: {
          $map: {
            input: '$answers',
            as: 'answer',
            in: {
              $mergeObjects: [
                '$$answer',
                {
                  answered: {
                    $cond: [
                      { $eq: ['$$answer._id', answerId] },
                      {
                        $concatArrays: [
                          {
                            $filter: {
                              input: arrayOrEmpty('$$answer.answered'),
                              as: 'voter',
                              cond: { $ne: ['$$voter', userId] }
                            }
                          },
                          [userId]
                        ]
                      },
                      {
                        $filter: {
                          input: arrayOrEmpty('$$answer.answered'),
                          as: 'voter',
                          cond: { $ne: ['$$voter', userId] }
                        }
                      }
                    ]
                  }
                }
              ]
            }
          }
        },
        updatedAt
      }
    }
  ];
}

function pollVoteSnapshot(poll) {
  const answers = Array.isArray(poll?.answers) ? poll.answers : [];
  const counts = answers.map(answer => ({
    id: answer?._id?.toString() ?? '',
    count: Array.isArray(answer?.answered) ? answer.answered.length : 0
  }));
  return {
    answers: counts,
    total: counts.reduce((sum, answer) => sum + answer.count, 0)
  };
}

function pollVoteHasUser(poll, userId) {
  const answers = Array.isArray(poll?.answers) ? poll.answers : [];
  return answers.some(answer =>
    Array.isArray(answer?.answered) &&
    answer.answered.some(id => id?.toString() === userId.toString())
  );
}

// Mirror the atomic replacement on the pre-image only to build the returned
// counts. The write itself remains the single findOneAndUpdate in addAtomicPollVote.
function pollVoteAfterSnapshot(poll, userId, answerId) {
  const answers = Array.isArray(poll?.answers) ? poll.answers : [];
  const updatedAnswers = answers.map(answer => {
    const answered = Array.isArray(answer?.answered) ? answer.answered : [];
    const remaining = answered.filter(id => id?.toString() !== userId.toString());
    if (answer?._id?.toString() === answerId.toString()) remaining.push(userId);
    return { _id: answer?._id, answered: remaining };
  });
  return pollVoteSnapshot({ answers: updatedAnswers });
}

async function addAtomicPollVote(pollId, answerId, userId, now) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await Poll.findOneAndUpdate(
      pollVoteFilter(pollId, answerId, userId, now),
      pollVotePipeline(userId, answerId, now),
      { returnDocument: 'before', projection: POLL_VOTE_PROJECTION, updatePipeline: true }
    );
    if (before) {
      return {
        status: 'updated',
        snapshot: pollVoteAfterSnapshot(before, userId, answerId),
        pollId: before._id,
        ownerId: before.userId,
        wasNewVote: !pollVoteHasUser(before, userId)
      };
    }

    // A miss may mean a concurrent vote filled/freed a slot or changed the
    // vote. Re-evaluate once against current state before rejecting the voter.
    if (attempt === 0) {
      const retryState = await Poll.findOne(
        { _id: pollId },
        { answers: 1, dateFor: 1 }
      );
      if (!retryState) return { status: 'ended' };
      const retryDate = new Date(retryState.dateFor);
      if (Number.isNaN(retryDate.getTime()) || retryDate < now) return { status: 'ended' };
      if (!Array.isArray(retryState.answers)) return { status: 'invalid-answer' };
    }
  }

  // A failed atomic match is classified by a read-only snapshot. This snapshot
  // never decides whether a vote is written; it only preserves the response.
  const current = await Poll.findOne(
    { _id: pollId },
    { answers: 1, dateFor: 1, userId: 1 }
  );
  if (!current) return { status: 'ended' };
  const dateFor = new Date(current.dateFor);
  if (Number.isNaN(dateFor.getTime()) || dateFor < now) return { status: 'ended' };

  const answers = Array.isArray(current.answers) ? current.answers : [];
  const selected = answers.find(answer => answer?._id?.toString() === answerId.toString());
  if (!selected) return { status: 'invalid-answer' };

  const snapshot = pollVoteSnapshot(current);
  if (!pollVoteHasUser(current, userId) && snapshot.total >= CONTENT_LIMITS.maxVotesPerPoll) return { status: 'full' };
  return { status: 'failed' };
}

exports.votePoll = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id) || !isValidObjectIdString(req.body?.answerId)) {
      return sendResult(req, res, { ok: false }, '/Polls');
    }

    const pollId = canonicalObjectId(req.params.id);
    const answerId = canonicalObjectId(req.body.answerId);
    const userId = canonicalObjectId(req.user?._id);
    if (!pollId || !answerId || !userId) return sendResult(req, res, { ok: false }, '/Polls');

    const now = new Date();
    const result = await addAtomicPollVote(
      new mongoose.Types.ObjectId(pollId),
      new mongoose.Types.ObjectId(answerId),
      new mongoose.Types.ObjectId(userId),
      now
    );

    if (result.status === 'ended') {
      return sendResult(req, res, { ok: false, error: 'Voting has ended.' }, '/Polls');
    }
    if (result.status === 'invalid-answer') return res.redirect('/Polls');
    if (result.status !== 'updated') return sendResult(req, res, { ok: false }, '/Polls');

    const snapshot = result.snapshot;
    if (!snapshot.answers.some(answer => answer.id === answerId)) {
      return sendResult(req, res, { ok: false }, '/Polls');
    }

    const io = req.app.get('io');
    if (io) {
      io.to(`poll:${result.pollId}`).emit('poll:update', {
        id: result.pollId.toString(),
        answers: snapshot.answers,
        total: snapshot.total
      });
      if (result.wasNewVote && snapshot.total % 10 === 0) {
        addNotification(req, io, result.ownerId, {
          type: 'poll',
          text: `${snapshot.total} votes have been cast on your poll.`,
          link: '/Polls'
        });
      }
    }
    return sendResult(req, res, { ok: true, total: snapshot.total }, req.get('Referrer') || '/Polls');
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to record your vote.' });
  }
};
