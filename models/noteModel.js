const mongoose = require('mongoose');

const EMAIL_LOCAL_PART_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const EMAIL_DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function isValidEmailDomain(domain) {
  if (domain.length > 253) return false;

  const labels = domain.split('.');
  if (labels.length < 2) return false;

  return labels.every(label => EMAIL_DOMAIN_LABEL_PATTERN.test(label));
}

function isValidEmailAddress(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return false;

  const trimmed = value.trim();
  if (trimmed.length > 254 || /\s/.test(trimmed)) return false;

  const parts = trimmed.split('@');
  if (parts.length !== 2) return false;

  const [local, domain] = parts;
  if (!local || local.length > 64) return false;
  if (!EMAIL_LOCAL_PART_PATTERN.test(local)) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;

  return isValidEmailDomain(domain);
}

const commentSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'dbUser', required: true },
  text: { type: String, required: true, trim: true, maxlength: 1000 }
}, { timestamps: true });

const userSchema = new mongoose.Schema({
  // TEMPORARY LEGACY USERID COMPATIBILITY:
  // Keep legacy UserID login/registration working until email OTP authentication replaces it.
  // Userid is never used as emailNormalized and never implies email verification.
  Userid: { type: String, required: true, unique: true, trim: true },
  emailNormalized: {
    type: String,
    trim: true,
    lowercase: true,
    maxlength: 254,
    validate: {
      validator: value => value === undefined || value === null || value === '' || isValidEmailAddress(value),
      message: 'Email is invalid'
    }
  },
  emailVerified: { type: Boolean, required: true, default: false },
  emailVerifiedAt: { type: Date, default: null },
  sessionVersion: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: {
      validator: value => Number.isSafeInteger(value) && value >= 0,
      message: 'sessionVersion must be a non-negative safe integer'
    }
  },
  username: { type: String, required: true, trim: true },
  semester: { type: String, required: true, trim: true },
  profilePic: { type: String, default: null },
  bio: { type: String, default: '', trim: true, maxlength: 500 }
}, { timestamps: true });

userSchema.index(
  { emailNormalized: 1 },
  {
    unique: true,
    partialFilterExpression: {
      emailNormalized: { $exists: true, $type: 'string', $gt: '' }
    }
  }
);

const textPostSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'dbUser', required: true },
  title: { type: String, required: true, trim: true },
  description: { type: String, required: true, trim: true },
  tags: [String],
  comments: [commentSchema]
}, { timestamps: true });

const conversationSchema = new mongoose.Schema({
  participants: [{ type: mongoose.Schema.Types.ObjectId, ref: 'dbUser' }],
  messages: [{
    sender: { type: mongoose.Schema.Types.ObjectId, ref: 'dbUser' },
    text: { type: String, required: true, trim: true },
    createdAt: { type: Date, default: Date.now }
  }]
}, { timestamps: true });

const eventSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'dbUser', required: true },
  picture: String,
  title: { type: String, required: true, trim: true },
  description: { type: String, required: true, trim: true },
  tags: [String],
  dateFor: { type: Date, required: true },
  location: { type: String, required: true, trim: true },
  attending: [{ type: mongoose.Schema.Types.ObjectId, ref: 'dbUser' }],
  comments: [commentSchema]
}, { timestamps: true });

const pollSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'dbUser', required: true },
  title: { type: String, required: true, trim: true },
  description: { type: String, trim: true },
  tags: [String],
  dateFor: { type: Date, required: true },
  answers: [{
    answer: { type: String, required: true, trim: true },
    answered: [{ type: mongoose.Schema.Types.ObjectId, ref: 'dbUser' }]
  }]
}, { timestamps: true });

const tPost = mongoose.model('tPost', textPostSchema);
const dbUser = mongoose.model('dbUser', userSchema);
const Conversation = mongoose.model('Conversation', conversationSchema);
const Event = mongoose.model('Event', eventSchema);
const Poll = mongoose.model('Poll', pollSchema);

module.exports = { tPost, dbUser, Conversation, Event, Poll };