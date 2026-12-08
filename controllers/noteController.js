const mongoose = require('mongoose');
const { tPost, dbUser, Conversation, Event, Poll } = require('../models/noteModel');
const { destroySession } = require('../services/sessionService');
const { isValidEmailAddress, normalizeEmail } = require('./emailOtpController');
const { safeLocalUrl } = require('../public/js/safeNavigation');
const { removeUploadedFile } = require('../services/secureImageUpload');
const { logSafeError } = require('../services/safeLogging');
const { canonicalObjectId, isValidObjectIdString } = require('../services/objectIdValidation');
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

function tagsFrom(value) {
  return value ? value.split(',').map(tag => tag.trim().toLowerCase()).filter(Boolean) : [];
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
    const username = String(req.body?.username || '').trim();
    const semester = String(req.body?.semester || '').trim();
    const form = { email: rawEmail.trim(), username, semester };

    if (!isValidEmailAddress(rawEmail) || !username || !semester) {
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
      if (!duplicate) {
        try {
          await emailOtpService.requestOtp(emailNormalized);
        } catch (error) {
          // Account remains unverified and OTP is not invalidated; safe generic response only.
          logSafeError('Registration OTP request failed', error);
          return res.status(202).render('createAcc', {
            error: null,
            success: 'Registration initiated. If a verification code can be sent, check your email.',
            form
          });
        }
      }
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
    const update = {
      username: String(req.body.username || '').trim(),
      semester: String(req.body.semester || '').trim(),
      bio: String(req.body.bio || '').trim()
    };
    if (!update.username || !update.semester) {
      return res.status(400).render('settings', { error: 'Name and role are required.', success: null });
    }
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
    const post = await tPost.create({ userId: req.user._id, title: req.body.title, description: req.body.description, tags: tagsFrom(req.body.tags) });
    sendResult(req, res, { ok: true, postId: post._id }, '/');
  } catch (error) {
    res.status(400).render('createTPost', { error: 'Please provide a title and description.' });
  }
};

exports.createEvent = async (req, res) => {
  try {
    await Event.create({
      userId: req.user._id,
      picture: req.file ? `/uploads/${req.file.filename}` : null,
      title: req.body.title,
      description: req.body.description,
      tags: tagsFrom(req.body.tags),
      dateFor: req.body.dateFor,
      location: req.body.location,
      attending: []
    });
    res.redirect('/Events');
  } catch (error) {
    await removeUploadedFile(req);
    res.status(400).render('createEvent', { error: 'Please complete all event fields.' });
  }
};

exports.addPoll = async (req, res) => {
  try {
    const options = String(req.body.options || '').split(',').map(option => option.trim()).filter(Boolean);
    if (options.length < 2) return res.status(400).render('createPoll', { error: 'Add at least two poll options.' });
    await Poll.create({
      userId: req.user._id,
      title: req.body.title,
      description: req.body.description,
      tags: tagsFrom(req.body.tags),
      dateFor: req.body.dateFor,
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
    if (!isValidObjectIdString(req.body.conversationId)) return sendResult(req, res, { ok: false }, '/Messages');
    const conversation = await Conversation.findOne({ _id: req.body.conversationId, participants: req.user._id });
    const text = String(req.body.text || '').trim();
    if (!conversation || !text) return sendResult(req, res, { ok: false }, '/Messages');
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

exports.addComment = async (req, res) => {
  try {
    const Model = req.body.itemType === 'event' ? Event : req.body.itemType === 'post' ? tPost : null;
    if (!Model) return res.redirect('/');
    const redirectTo = safeLocalUrl(req.body.redirectTo) || '/';
    if (!isValidObjectIdString(req.body.itemId)) return res.redirect(redirectTo);
    const item = await Model.findById(req.body.itemId);
    const text = String(req.body.text || '').trim();
    if (!item || !text) return res.redirect(redirectTo);
    item.comments.push({ user: req.user._id, text });
    await item.save();
    const populated = await Model.findById(item._id).populate('comments.user');
    const populatedComments = populated?.comments || [];
    const comment = toPublicComment(populatedComments[populatedComments.length - 1]);
    const io = req.app.get('io');
    io.to(`${req.body.itemType}:${item._id}`).emit('comment:new', { itemId: item._id.toString(), comment });
    addNotification(req, io, item.userId, { type: 'comment', text: `${req.user.username} commented on your ${req.body.itemType}.`, link: redirectTo });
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

exports.attendEvent = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id)) return res.redirect('/Events');
    const event = await Event.findById(req.params.id);
    if (!event) return res.redirect('/Events');
    const userId = req.user._id.toString();
    const index = event.attending.findIndex(attendee => attendee.toString() === userId);
    if (index === -1) event.attending.push(req.user._id);
    else event.attending.splice(index, 1);
    await event.save();
    const count = event.attending.length;
    const io = req.app.get('io');
    emitCount(io, `event:${event._id}`, 'event:attendance', event._id, count);
    if (index === -1 && count % 10 === 0) addNotification(req, io, event.userId, { type: 'event', text: `${count} people are attending your event.`, link: `/Events/${event._id}` });
    sendResult(req, res, { ok: true, attending: count, attendingSelf: index === -1 }, req.get('Referrer') || '/Events');
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to update attendance.' });
  }
};

exports.votePoll = async (req, res) => {
  try {
    if (!isValidObjectIdString(req.params.id) || !isValidObjectIdString(req.body.answerId)) return sendResult(req, res, { ok: false }, '/Polls');
    const poll = await Poll.findById(req.params.id);
    if (!poll || new Date(poll.dateFor) < new Date()) return sendResult(req, res, { ok: false, error: 'Voting has ended.' }, '/Polls');
    const selected = poll.answers.id(req.body.answerId);
    if (!selected) return res.redirect('/Polls');
    const userId = req.user._id.toString();
    poll.answers.forEach(answer => { answer.answered = answer.answered.filter(id => id.toString() !== userId); });
    selected.answered.push(req.user._id);
    await poll.save();
    const total = poll.answers.reduce((sum, answer) => sum + answer.answered.length, 0);
    const io = req.app.get('io');
    io.to(`poll:${poll._id}`).emit('poll:update', { id: poll._id.toString(), answers: poll.answers.map(answer => ({ id: answer._id.toString(), count: answer.answered.length })), total });
    if (total % 10 === 0) addNotification(req, io, poll.userId, { type: 'poll', text: `${total} votes have been cast on your poll.`, link: '/Polls' });
    sendResult(req, res, { ok: true, total }, req.get('Referrer') || '/Polls');
  } catch (error) {
    res.status(500).render('error', { error: 'Unable to record your vote.' });
  }
};
