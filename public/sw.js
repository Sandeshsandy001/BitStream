const SW_DOWNLOAD_PREFIX = '/__sw-download/';
const STREAM_HIGH_WATER_MARK = 4194304; // 4 MB ByteLengthQueuingStrategy highWaterMark

const pendingDownloads = new Map();

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function buildContentDisposition(rawName) {
  const safeName =
    String(rawName || 'download.bin')
      .replace(/["\r\n]/g, '_')
      .trim() || 'download.bin';
  const asciiName = safeName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encoded}`;
}

function sanitizeMimeType(rawMime) {
  if (typeof rawMime !== 'string') return 'application/octet-stream';
  const cleaned = rawMime.split(';')[0].trim().replace(/[\r\n]/g, '');
  return /^[a-z0-9]+\/[a-z0-9.+-]+$/i.test(cleaned) ? cleaned : 'application/octet-stream';
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data.type !== 'string') return;

  if (data.type === 'KEEPALIVE') {
    return;
  }

  if (data.type === 'REGISTER_DOWNLOAD') {
    const port = event.ports && event.ports[0];
    if (!port || !data.id) return;

    const entry = {
      id: data.id,
      name: data.name || 'download.bin',
      size: Number(data.size) || 0,
      mimeType: sanitizeMimeType(data.mimeType || data.fileType),
      port,
      controller: null,
      pendingQueue: [],
      heldBytes: 0,
      readyToAckBytes: 0,
      eofReceived: false,
      closed: false,
      resolveDone: null,
      createdAt: Date.now(),
    };

    const flushAckIfDrained = (controller) => {
      if (!controller || controller.desiredSize <= 0) return;
      if (entry.heldBytes > 0) {
        entry.readyToAckBytes += entry.heldBytes;
        entry.heldBytes = 0;
      }
      if (entry.readyToAckBytes > 0) {
        try {
          port.postMessage({ type: 'SW_FLUSH_ACK', bytes: entry.readyToAckBytes });
        } catch {
          // Ignore closed port
        }
        entry.readyToAckBytes = 0;
      }
    };

    const finalizeClose = (controller) => {
      if (entry.closed) return;
      entry.closed = true;
      flushAckIfDrained(controller);
      try {
        controller.close();
      } catch {
        // Ignore already-closed controller
      }
      try {
        port.postMessage({ type: 'SW_CLOSED', id: entry.id });
        port.close();
      } catch {
        // Ignore
      }
      if (entry.resolveDone) entry.resolveDone();
    };

    const drainPendingQueue = (controller) => {
      while (entry.pendingQueue.length > 0 && controller.desiredSize > 0) {
        const nextChunk = entry.pendingQueue.shift();
        controller.enqueue(nextChunk);
        if (controller.desiredSize > 0) {
          entry.readyToAckBytes += nextChunk.byteLength;
        } else {
          entry.heldBytes += nextChunk.byteLength;
        }
      }
      flushAckIfDrained(controller);
      if (entry.eofReceived && entry.pendingQueue.length === 0) {
        finalizeClose(controller);
      }
    };

    entry.drainPendingQueue = drainPendingQueue;
    entry.finalizeClose = finalizeClose;
    entry.flushAckIfDrained = flushAckIfDrained;

    port.onmessage = (msgEvent) => {
      const msg = msgEvent.data;
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'PING') return;

      if (msg.type === 'CHUNK') {
        if (entry.closed) return;
        const u8 = new Uint8Array(msg.buffer);
        const controller = entry.controller;

        if (!controller) {
          entry.pendingQueue.push(u8);
          return;
        }

        if (entry.pendingQueue.length === 0 && controller.desiredSize > 0) {
          controller.enqueue(u8);
          if (controller.desiredSize > 0) {
            entry.readyToAckBytes += u8.byteLength;
            // Batch ACKs every 256 KB only while consumer has remaining desiredSize > 0
            if (entry.readyToAckBytes >= 262144) {
              flushAckIfDrained(controller);
            }
          } else {
            entry.heldBytes += u8.byteLength;
          }
        } else {
          entry.pendingQueue.push(u8);
        }
        return;
      }

      if (msg.type === 'EOF') {
        entry.eofReceived = true;
        if (entry.controller) {
          drainPendingQueue(entry.controller);
        }
        return;
      }

      if (msg.type === 'ABORT') {
        if (!entry.closed) {
          entry.closed = true;
          entry.pendingQueue = [];
          try {
            if (entry.controller) {
              entry.controller.error(new Error('Transfer aborted'));
            }
          } catch {
            // Ignore
          }
          try {
            port.close();
          } catch {
            // Ignore
          }
          if (entry.resolveDone) entry.resolveDone();
        }
        pendingDownloads.delete(entry.id);
      }
    };

    pendingDownloads.set(data.id, entry);
    port.postMessage({ type: 'SW_READY', id: data.id });
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(SW_DOWNLOAD_PREFIX)) {
    return;
  }

  const downloadId = decodeURIComponent(url.pathname.slice(SW_DOWNLOAD_PREFIX.length));
  const entry = pendingDownloads.get(downloadId);
  if (!entry) {
    event.respondWith(
      new Response('Download session not found or already consumed.', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }),
    );
    return;
  }

  pendingDownloads.delete(downloadId);

  const donePromise = new Promise((resolve) => {
    entry.resolveDone = resolve;
  });
  event.waitUntil(donePromise);

  const stream = new ReadableStream(
    {
      start(controller) {
        entry.controller = controller;
        try {
          entry.port.postMessage({ type: 'SW_FETCH_STARTED', id: entry.id });
        } catch {
          // Ignore
        }
        if (entry.pendingQueue.length > 0 || entry.eofReceived) {
          entry.drainPendingQueue(controller);
        }
      },
      pull(controller) {
        // Consumer drained below highWaterMark so desiredSize > 0
        entry.drainPendingQueue(controller);
      },
      cancel() {
        if (!entry.closed) {
          entry.closed = true;
          entry.pendingQueue = [];
          try {
            entry.port.postMessage({ type: 'SW_CANCELLED', id: entry.id });
            entry.port.close();
          } catch {
            // Ignore
          }
          if (entry.resolveDone) entry.resolveDone();
        }
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: STREAM_HIGH_WATER_MARK }),
  );

  const headers = new Headers({
    'Content-Type': entry.mimeType || 'application/octet-stream',
    'Content-Disposition': buildContentDisposition(entry.name),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  if (entry.size >= 0 && Number.isFinite(entry.size)) {
    headers.set('Content-Length', String(entry.size));
  }

  event.respondWith(
    new Response(stream, {
      status: 200,
      statusText: 'OK',
      headers,
    }),
  );
});
