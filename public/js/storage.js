const SW_READY_TIMEOUT_MS = 6000;
const SW_FETCH_TIMEOUT_MS = 3500;
const SW_KEEPALIVE_INTERVAL_MS = 15000;

export const MIME_EXTENSION_MAP = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/svg+xml': '.svg',
  'image/x-adobe-dng': '.dng',
  'image/dng': '.dng',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/avi': '.avi',
  'video/x-msvideo': '.avi',
  'video/3gpp': '.3gp',
  'video/mpeg': '.mpeg',
  'video/ogg': '.ogv',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/flac': '.flac',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
};

export const EXTENSION_MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
  '.dng': 'image/x-adobe-dng',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
  '.mpeg': 'video/mpeg',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

export function normalizeMimeType(mimeType) {
  if (typeof mimeType !== 'string') return '';
  return mimeType.split(';')[0].trim().toLowerCase();
}

export function sanitizeFilename(rawName) {
  if (typeof rawName !== 'string') return 'download.bin';
  const base = rawName.replace(/^.*[\\/]/, '');
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  return cleaned || 'download.bin';
}

/**
 * Preserve existing valid extensions (/\.[a-z0-9]{1,8}$/i) or infer one from MIME type
 * when mobile share sheets / photo pickers supply extensionless filenames.
 */
export function inferFilenameWithExtension(rawName, mimeType) {
  const safeBase = sanitizeFilename(rawName);
  if (/\.[a-z0-9]{1,8}$/i.test(safeBase)) {
    return safeBase;
  }
  const normalizedMime = normalizeMimeType(mimeType);
  const inferredExt = MIME_EXTENSION_MAP[normalizedMime];
  if (!inferredExt) {
    return safeBase;
  }
  return `${safeBase.replace(/\.+$/, '')}${inferredExt}`;
}

/**
 * Build Windows/Chromium showSaveFilePicker options with matching types hint
 * so Save As dialog keeps the file extension instead of saving as generic "File".
 */
export function buildSaveFilePickerOptions(rawName, mimeType) {
  const suggestedName = inferFilenameWithExtension(rawName, mimeType);
  const extMatch = suggestedName.match(/(\.[a-z0-9]{1,8})$/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  const normalizedMime = normalizeMimeType(mimeType);
  const resolvedMime =
    (normalizedMime && normalizedMime !== 'application/octet-stream'
      ? normalizedMime
      : '') ||
    (ext ? EXTENSION_MIME_MAP[ext] : '') ||
    normalizedMime ||
    'application/octet-stream';

  const options = {
    suggestedName,
    excludeAcceptAllOption: false,
  };

  if (ext && /^[a-z0-9]+\/[a-z0-9.+-]+$/i.test(resolvedMime)) {
    options.types = [
      {
        description: `${ext.slice(1).toUpperCase()} File`,
        accept: {
          [resolvedMime]: [ext],
        },
      },
    ];
  }

  return options;
}

export function detectReceiverCapabilities(preferredMode = 'auto') {
  const hasFileSystemAccess =
    typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function';
  const hasDirectoryPicker =
    typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  const hasServiceWorker =
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    window.isSecureContext === true;

  let engine = 'tier3-blob';
  if (preferredMode === 'tier1' && hasFileSystemAccess) {
    engine = 'tier1';
  } else if (preferredMode === 'tier2' && hasServiceWorker) {
    engine = 'tier2';
  } else if (preferredMode === 'auto') {
    if (hasFileSystemAccess) {
      engine = 'tier1';
    } else if (hasServiceWorker) {
      engine = 'tier2';
    }
  } else if (hasFileSystemAccess) {
    engine = 'tier1';
  } else if (hasServiceWorker) {
    engine = 'tier2';
  }

  return {
    engine,
    hasFileSystemAccess,
    hasDirectoryPicker,
    hasServiceWorker,
    isSecureContext: typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false,
  };
}

/**
 * Ensure /sw.js is registered and actively controlling the current page.
 */
export async function ensureServiceWorkerReady() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    throw new Error('Service Worker streaming requires a secure context (HTTPS or localhost).');
  }

  const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;

  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 2500);
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        },
        { once: true },
      );
    });
  }

  const target = navigator.serviceWorker.controller || registration.active;
  if (!target) {
    throw new Error('Service Worker failed to activate.');
  }
  return { registration, controller: target };
}

/**
 * Open a non-colliding file handle inside a user-selected directory (Tier 1 batch mode).
 */
export async function openUniqueFileInDirectory(dirHandle, rawName, mimeType = '') {
  const safeName = inferFilenameWithExtension(rawName, mimeType);
  const dotIdx = safeName.lastIndexOf('.');
  const stem = dotIdx > 0 ? safeName.slice(0, dotIdx) : safeName;
  const ext = dotIdx > 0 ? safeName.slice(dotIdx) : '';

  let candidate = safeName;
  for (let index = 1; index < 1000; index += 1) {
    try {
      await dirHandle.getFileHandle(candidate, { create: false });
      candidate = `${stem} (${index})${ext}`;
    } catch {
      break;
    }
  }

  return dirHandle.getFileHandle(candidate, { create: true });
}

/**
 * Tier 1 Writer: FileSystemWritableFileStream with strict sequential promise queue.
 */
export async function createTier1FileWriter(fileHandle, { onFlushed }) {
  const writable = await fileHandle.createWritable();
  let writeQueue = Promise.resolve();
  let aborted = false;
  let writeError = null;

  return {
    engine: 'tier1',
    write(arrayBuffer) {
      if (aborted || writeError) return;
      const byteLength = arrayBuffer.byteLength;
      writeQueue = writeQueue
        .then(async () => {
          if (aborted) return;
          await writable.write(arrayBuffer);
          if (onFlushed) onFlushed(byteLength);
        })
        .catch((err) => {
          writeError = err;
        });
    },
    async finish() {
      await writeQueue;
      if (writeError) throw writeError;
      if (!aborted) {
        await writable.close();
      }
    },
    async abort() {
      aborted = true;
      try {
        await writeQueue;
      } catch {
        // Ignore queued error during abort
      }
      try {
        await writable.abort();
      } catch {
        // Ignore already-closed writable errors
      }
    },
  };
}

/**
 * Tier 2 Writer: Service Worker ReadableStream via MessageChannel (zero-copy transferable).
 */
export async function createTier2ServiceWorkerWriter({
  id,
  name,
  size,
  mimeType,
  onFlushed,
  onCancel,
}) {
  const { controller } = await ensureServiceWorkerReady();
  const resolvedMime = normalizeMimeType(mimeType) || 'application/octet-stream';
  const safeName = inferFilenameWithExtension(name, resolvedMime);
  const downloadId = id || (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
  const downloadUrl = `/__sw-download/${encodeURIComponent(downloadId)}`;
  const channel = new MessageChannel();

  let iframe = null;
  let fallbackAnchor = null;
  let keepaliveTimer = null;
  let closed = false;
  let resolveClosed;
  let rejectClosed;
  const closedPromise = new Promise((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });

  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let resolveFetchStarted;
  let rejectFetchStarted;
  const fetchStartedPromise = new Promise((resolve, reject) => {
    resolveFetchStarted = resolve;
    rejectFetchStarted = reject;
  });

  const readyTimer = setTimeout(() => {
    rejectReady(new Error('Timed out waiting for Service Worker registration acknowledgement.'));
  }, SW_READY_TIMEOUT_MS);

  channel.port1.onmessage = (event) => {
    const msg = event.data;
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'SW_READY':
        clearTimeout(readyTimer);
        resolveReady();
        break;
      case 'SW_FETCH_STARTED':
        resolveFetchStarted();
        break;
      case 'SW_FLUSH_ACK':
        if (onFlushed && typeof msg.bytes === 'number' && msg.bytes > 0) {
          onFlushed(msg.bytes);
        }
        break;
      case 'SW_CLOSED':
        closed = true;
        resolveClosed();
        break;
      case 'SW_CANCELLED':
        closed = true;
        rejectClosed(new Error('Download cancelled by browser download manager.'));
        if (onCancel) onCancel();
        break;
      case 'SW_ERROR':
        closed = true;
        rejectClosed(new Error(msg.message || 'Service Worker stream failed.'));
        break;
      default:
        break;
    }
  };

  controller.postMessage(
    {
      type: 'REGISTER_DOWNLOAD',
      id: downloadId,
      name: safeName,
      size: Number(size) || 0,
      mimeType: resolvedMime,
      fileType: resolvedMime,
    },
    [channel.port2],
  );

  await readyPromise;

  // Trigger download via hidden iframe so main WebRTC page never navigates
  iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.src = downloadUrl;
  document.body.appendChild(iframe);

  // Fallback anchor trigger if iframe fetch does not start quickly
  const fallbackTimer = setTimeout(() => {
    fallbackAnchor = document.createElement('a');
    fallbackAnchor.href = downloadUrl;
    fallbackAnchor.download = safeName;
    fallbackAnchor.style.display = 'none';
    document.body.appendChild(fallbackAnchor);
    fallbackAnchor.click();
  }, 1400);

  const fetchFailTimer = setTimeout(() => {
    rejectFetchStarted(new Error('Browser did not start Service Worker download stream.'));
  }, SW_FETCH_TIMEOUT_MS);

  try {
    await fetchStartedPromise;
  } finally {
    clearTimeout(fallbackTimer);
    clearTimeout(fetchFailTimer);
  }

  keepaliveTimer = setInterval(() => {
    if (closed) return;
    try {
      channel.port1.postMessage({ type: 'PING' });
      const activeSw = navigator.serviceWorker.controller || controller;
      activeSw.postMessage({ type: 'KEEPALIVE' });
    } catch {
      // Ignore closed channel errors
    }
  }, SW_KEEPALIVE_INTERVAL_MS);

  function cleanupDomAndTimers() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    setTimeout(() => {
      if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe);
      if (fallbackAnchor && fallbackAnchor.parentNode) {
        fallbackAnchor.parentNode.removeChild(fallbackAnchor);
      }
      iframe = null;
      fallbackAnchor = null;
      try {
        channel.port1.close();
      } catch {
        // Ignore
      }
    }, 1000);
  }

  return {
    engine: 'tier2',
    write(arrayBuffer) {
      if (closed) return;
      channel.port1.postMessage({ type: 'CHUNK', buffer: arrayBuffer }, [arrayBuffer]);
    },
    async finish() {
      if (!closed) {
        channel.port1.postMessage({ type: 'EOF' });
        await Promise.race([
          closedPromise,
          new Promise((resolve) => setTimeout(resolve, 15000)),
        ]);
      }
      cleanupDomAndTimers();
    },
    async abort() {
      if (!closed) {
        closed = true;
        try {
          channel.port1.postMessage({ type: 'ABORT' });
        } catch {
          // Ignore
        }
      }
      cleanupDomAndTimers();
    },
  };
}

/**
 * Tier 3 Fallback: In-memory Blob accumulator ONLY when Service Workers are unavailable.
 */
export function createTier3BlobWriter({ name, mimeType, onFlushed }) {
  const safeName = inferFilenameWithExtension(name, mimeType);
  let chunks = [];
  let aborted = false;

  return {
    engine: 'tier3-blob',
    write(arrayBuffer) {
      if (aborted) return;
      chunks.push(arrayBuffer);
      if (onFlushed) onFlushed(arrayBuffer.byteLength);
    },
    async finish() {
      if (aborted) return;
      const blob = new Blob(chunks, { type: mimeType || 'application/octet-stream' });
      chunks = [];
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = safeName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        if (a.parentNode) a.parentNode.removeChild(a);
        URL.revokeObjectURL(url);
      }, 4000);
    },
    async abort() {
      aborted = true;
      chunks = [];
    },
  };
}
