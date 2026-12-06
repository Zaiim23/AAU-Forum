const mongoose = require('mongoose');

const otpTokenSchema = new mongoose.Schema({
  emailNormalized: { type: String, required: true, trim: true, lowercase: true, unique: true },
  otpHash: {
    type: mongoose.Schema.Types.Buffer,
    required: true,
    validate: {
      validator: value => value?.length === 32,
      message: 'otpHash must be a 32-byte HMAC-SHA256 hash'
    }
  },
  expiresAt: { type: Date, required: true },
  failedAttempts: { type: Number, required: true, default: 0, min: 0 }
}, { timestamps: true });

otpTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const OTPToken = mongoose.model('OTPToken', otpTokenSchema, 'otp_tokens');

module.exports = { OTPToken };
