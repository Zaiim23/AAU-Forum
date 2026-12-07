'use strict';

const { logSafeError } = require('./safeLogging');

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

function withTimeout(promise, timeoutMs, label, onTimeout = null) {
  let timer;
  const boundedTimeoutMs = Math.max(0, Number(timeoutMs) || 0);
  const timeout = new Promise((resolve, reject) => {
    void resolve;
    timer = setTimeout(() => {
      try { onTimeout?.(); }
      catch { /* Preserve the shutdown timeout error. */ }
      reject(new Error(`${label} timed out.`));
    }, boundedTimeoutMs);
    timer.unref?.();
  });

  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function createGracefulShutdown({
  closeSocketIoAndHttpServer,
  waitForSessionOperations = () => Promise.resolve(),
  disconnectDatabase,
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  forceClose = () => {}
} = {}) {
  if (typeof closeSocketIoAndHttpServer !== 'function') throw new TypeError('closeSocketIoAndHttpServer is required.');
  if (typeof waitForSessionOperations !== 'function') throw new TypeError('waitForSessionOperations must be a function.');
  if (typeof disconnectDatabase !== 'function') throw new TypeError('disconnectDatabase is required.');
  if (typeof forceClose !== 'function') throw new TypeError('forceClose must be a function.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be a positive safe integer.');

  let shutdownPromise = null;
  let disconnectPromise = null;
  let disconnectCalled = false;

  function disconnectOnce() {
    if (!disconnectCalled) {
      disconnectCalled = true;
      disconnectPromise = Promise.resolve().then(() => disconnectDatabase());
    }
    return disconnectPromise;
  }

  async function runShutdown() {
    const errors = [];
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());

    try {
      await withTimeout(
        (async () => {
          await closeSocketIoAndHttpServer();
          await waitForSessionOperations();
        })(),
        remaining(),
        'Closing HTTP/Socket.IO and draining session operations',
        forceClose
      );
    } catch (error) { errors.push(error); }

    try {
      await withTimeout(disconnectOnce(), remaining(), 'Disconnecting shared MongoDB client');
    } catch (error) { errors.push(error); }

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Graceful shutdown failed.');
  }

  function shutdown() {
    if (!shutdownPromise) shutdownPromise = runShutdown();
    return shutdownPromise;
  }

  return shutdown;
}

function registerGracefulShutdown(shutdown, target = process, onError = error => { logSafeError('Graceful shutdown failed', error); target.exitCode = 1; }) {
  if (typeof shutdown !== 'function') throw new TypeError('shutdown must be a function.');
  if (!target || typeof target.on !== 'function') throw new TypeError('A signal target is required.');

  function handleSignal() {
    return Promise.resolve().then(shutdown).catch(onError);
  }

  target.on('SIGINT', handleSignal);
  target.on('SIGTERM', handleSignal);
  return handleSignal;
}

module.exports = { createGracefulShutdown, registerGracefulShutdown, DEFAULT_SHUTDOWN_TIMEOUT_MS };
