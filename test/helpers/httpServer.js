'use strict';

const http = require('node:http');

function closeServer(server) {
  if (!server.listening) return Promise.resolve();

  return new Promise((resolve, reject) => {
    server.close(error => {
      if (error) reject(error);
      else resolve();
    });
    server.closeAllConnections?.();
  });
}

async function startTestHttpServer(app) {
  if (typeof app !== 'function') {
    throw new TypeError('app must be a function');
  }

  const server = http.createServer(app);

  try {
    await new Promise((resolve, reject) => {
      const onError = error => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    const address = server.address();
    if (!address || typeof address === 'string' || !Number.isInteger(address.port)) {
      throw new Error('Test HTTP server did not return a usable local address');
    }

    const url = `http://127.0.0.1:${address.port}`;
    let closed = false;
    let closePromise = null;

    async function close() {
      if (closed) return;
      if (closePromise) return closePromise;

      closePromise = (async () => {
        try {
          await closeServer(server);
          closed = true;
        } finally {
          closePromise = null;
        }
      })();

      return closePromise;
    }

    return { server, url, baseUrl: url, close };
  } catch (error) {
    await closeServer(server);
    throw error;
  }
}

module.exports = { startTestHttpServer };
