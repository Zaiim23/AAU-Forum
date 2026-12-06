'use strict';

function createApp({ notificationCounts = new Map(), notifications = new Map() } = {}) {
  const values = { notificationCounts, notifications };
  return {
    get(name) {
      return values[name];
    },
    set(name, value) {
      values[name] = value;
    }
  };
}

function createRequest(overrides = {}) {
  return {
    session: {},
    app: createApp(),
    ...overrides
  };
}

function createResponse() {
  return {
    locals: {},
    statusCode: 200,
    renderCalls: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    render(view, locals) {
      this.renderCalls.push({ view, locals });
      return this;
    }
  };
}

module.exports = { createApp, createRequest, createResponse };
