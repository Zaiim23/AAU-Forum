'use strict';

const TRACKED_METHODS = ['get', 'set', 'touch', 'destroy'];

function trackSessionOperations(sessionStore) {
  let pendingOperations = 0;
  let idleWaiters = [];

  function settleOne() {
    pendingOperations -= 1;
    if (pendingOperations !== 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function wrapMethod(methodName) {
    const original = sessionStore?.[methodName];
    if (typeof original !== 'function') return;

    sessionStore[methodName] = function trackedSessionMethod(...args) {
      let callbackIndex = -1;
      for (let index = args.length - 1; index >= 0; index -= 1) {
        if (typeof args[index] === 'function') { callbackIndex = index; break; }
      }

      if (callbackIndex === -1) { args.push(() => {}); callbackIndex = args.length - 1; }
      const originalCallback = args[callbackIndex];
      let completed = false;

      pendingOperations += 1;
      function complete() {
        if (completed) return;
        completed = true;
        settleOne();
      }

      args[callbackIndex] = function trackedCallback(...callbackArgs) {
        try { return originalCallback.apply(this, callbackArgs); }
        finally { complete(); }
      };

      try { return original.apply(this, args); }
      catch (error) { complete(); throw error; }
    };
  }

  for (const methodName of TRACKED_METHODS) wrapMethod(methodName);

  return {
    waitForIdle() {
      if (pendingOperations === 0) return Promise.resolve();
      return new Promise(resolve => idleWaiters.push(resolve));
    },
    pendingCount() { return pendingOperations; }
  };
}

module.exports = { trackSessionOperations, TRACKED_METHODS };
