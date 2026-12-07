const mongoose = require('mongoose');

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
    console.error('MongoDB connection error:', error.message);
    return false;
  }
}

module.exports = connectDatabase;
