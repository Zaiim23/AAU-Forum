const mongoose = require('mongoose');
const { logSafeError } = require('../services/safeLogging');

async function connectDatabase({ required = false } = {}) {
  if (!process.env.MONGODB_URI || !process.env.MONGODB_URI.trim()) {
    if (required) throw new Error('MONGODB_URI is required.');
    console.warn('MONGODB_URI is not configured. Database features are unavailable.');
    return false;
  }

  try {
    await mongoose.connect(process.env.MONGODB_URI.trim(), { serverSelectionTimeoutMS: 3000 });
    console.log('Connected to MongoDB');
    return true;
  } catch (error) {
    if (required) throw error;
    logSafeError('MongoDB connection error', error);
    return false;
  }
}

module.exports = connectDatabase;
