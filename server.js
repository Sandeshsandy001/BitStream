import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000; // 10 minutes for unused pairing PINs
const DEFAULT_RECONNECT_GRACE_MS = 2 * 60 * 1000; // 2 minutes if both peers drop simultaneously
const DEFAULT_MAX_PIN_ATTEMPTS = 5;
const DEFAULT_LOCKOUT_MS = 60 * 1000; // 60 seconds
const DEFAULT_SWEEP_INTERVAL_MS = 30 * 1000;

/**
 * Load key=value pairs from a local .env file without overriding existing process.env variables.
 */
export function loadEnvFile(envPath = path.join(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

/**
 * Build WebRTC iceServers array from environment variables.
 */
export function buildIceConfig(env = process.env) {
  const rawStun = (env.STUN_URLS || '').trim();
  const stunUrls = rawStun
    ? rawStun.split(',').map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_STUN_URLS];

  const iceServers = [];
  if (stunUrls.length > 0) {
    iceServers.push({ urls: stunUrls });
  }

  const rawTurnUrl = (env.TURN_URL || '').trim();
  const turnUrls = rawTurnUrl
    ? rawTurnUrl.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const turnUsername = (env.TURN_USERNAME || '').trim();
  const turnCredential = (env.TURN_CREDENTIAL || '').trim();

  if (turnUrls.length > 0) {
    const turnEntry = {
      urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls,
    };
    if (turnUsername) turnEntry.username = turnUsername;
    if (turnCredential) turnEntry.credential = turnCredential;
    iceServers.push(turnEntry);
  }

  return {
    iceServers,
    hasTurn: turnUrls.length > 0,
  };
}

/**
 * Inspect OS network interfaces and rank non-internal IPv4 addresses,
 * deprioritizing virtual adapters (Docker/WSL/VMware/VirtualBox/Hyper-V).
 */
export function getPrioritizedLanIps(interfacesMap = os.networkInterfaces()) {
  const virtualNamePattern =
    /docker|wsl|vethernet|vmware|virtualbox|vbox|hyper-v|loopback|utun|tun|tap|tailscale|zerotier|bridge/i;
  const virtualMacPrefixPattern = /^(?:0a:00:27|00:05:69|00:0c:29|00:50:56|00:15:5d):/i;

  const candidates = [];
  for (const [name, addrs] of Object.entries(interfacesMap || {})) {
    if (!Array.isArray(addrs)) continue;
    for (const iface of addrs) {
      const isIPv4 = iface.family === 'IPv4' || iface.family === 4;
      if (!isIPv4 || iface.internal) continue;
      const ip = iface.address;
      if (!ip || ip.startsWith('169.254.')) continue;

      const mac = typeof iface.mac === 'string' ? iface.mac : '';
      const isDockerSubnet = /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
      const isVboxHostOnly = /^192\.168\.56\./.test(ip);
      const isVirtual =
        virtualNamePattern.test(name) ||
        virtualMacPrefixPattern.test(mac) ||
        isDockerSubnet ||
        isVboxHostOnly;

      let score = 50;
      if (isVirtual) {
        score = 10;
      } else if (ip.startsWith('192.168.')) {
        score = 100;
      } else if (ip.startsWith('10.')) {
        score = 80;
      }

      candidates.push({
        ip,
        interface: name,
        isVirtual,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip));

  const seen = new Set();
  const deduped = [];
  for (const item of candidates) {
    if (seen.has(item.ip)) continue;
    seen.add(item.ip);
    deduped.push(item);
  }

  const physicalIps = deduped.filter((item) => !item.isVirtual).map((item) => item.ip);
  const lanIps = physicalIps.length > 0 ? physicalIps : deduped.map((item) => item.ip);

  return {
    lanIps,
    interfaces: deduped,
  };
}

function safeTimingEqualHex(candidateHex, expectedBuffer) {
  if (typeof candidateHex !== 'string' || !/^[0-9a-f]{64}$/i.test(candidateHex)) {
    return false;
  }
  const candidateBuf = Buffer.from(candidateHex, 'hex');
  if (candidateBuf.length !== expectedBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidateBuf, expectedBuffer);
}

function hashPasscode(saltHex, passcode) {
  return crypto
    .createHash('sha256')
    .update(`${saltHex}:${passcode}`)
    .digest();
}

function verifyPasscode(saltHex, expectedHashBuf, candidatePasscode) {
  if (typeof candidatePasscode !== 'string' || !expectedHashBuf) {
    return false;
  }
  const candidateHash = hashPasscode(saltHex, candidatePasscode);
  if (candidateHash.length !== expectedHashBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidateHash, expectedHashBuf);
}

function sendJson(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

function extractClientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

function sanitizeDeviceName(rawName, fallback) {
  if (typeof rawName !== 'string') return fallback;
  const cleaned = rawName.trim().replace(/[\r\n\t<>]/g, '').slice(0, 48);
  return cleaned || fallback;
}

function normalizeRoomCode(rawCode) {
  if (typeof rawCode !== 'string') return '';
  return rawCode.trim().replace(/\s+/g, '').toUpperCase();
}

/**
 * Create an isolated signaling + static HTTP/WebSocket server instance.
 */
export function createSignalingServer(options = {}) {
  const env = options.env || process.env;
  const trustProxy =
    options.trustProxy ?? String(env.TRUST_PROXY || '').toLowerCase() === 'true';
  const pairingTtlMs =
    options.pairingTtlMs ?? (Number(env.PAIRING_TTL_MS) || DEFAULT_PAIRING_TTL_MS);
  const reconnectGraceMs =
    options.reconnectGraceMs ?? (Number(env.RECONNECT_GRACE_MS) || DEFAULT_RECONNECT_GRACE_MS);
  const maxPinAttempts =
    options.maxPinAttempts ?? (Number(env.MAX_PIN_ATTEMPTS) || DEFAULT_MAX_PIN_ATTEMPTS);
  const lockoutMs =
    options.lockoutMs ?? (Number(env.LOCKOUT_MS) || DEFAULT_LOCKOUT_MS);
  const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const publicDir = options.publicDir || path.join(__dirname, 'public');

  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) {
    app.set('trust proxy', true);
  }

  const rooms = new Map(); // roomCode -> roomState
  const ipRateLimits = new Map(); // ip -> { count, windowStart, lockedUntil }
  const wsRateLimits = new Map(); // wsId -> { count, windowStart, lockedUntil }

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      activeRooms: rooms.size,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get('/api/ice-config', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildIceConfig(env));
  });

  app.get('/api/network-info', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(getPrioritizedLanIps());
  });

  // Ensure Service Worker updates immediately without stale browser caching
  app.get('/sw.js', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Service-Worker-Allowed', '/');
    res.sendFile(path.join(publicDir, 'sw.js'));
  });

  app.use(express.static(publicDir));

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    maxPayload: 64 * 1024,
  });

  function generateUniquePin() {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const pin = crypto.randomInt(100000, 1000000).toString();
      if (!rooms.has(pin)) return pin;
    }
    throw new Error('Failed to allocate unique 6-digit pairing PIN');
  }

  function isLockedOut(map, key, now) {
    const entry = map.get(key);
    if (!entry) return 0;
    if (entry.lockedUntil > now) {
      return Math.ceil((entry.lockedUntil - now) / 1000);
    }
    if (now - entry.windowStart > lockoutMs) {
      map.delete(key);
    }
    return 0;
  }

  function recordFailedAttempt(map, key, now) {
    let entry = map.get(key);
    if (!entry || now - entry.windowStart > lockoutMs) {
      entry = { count: 0, windowStart: now, lockedUntil: 0 };
    }
    entry.count += 1;
    if (entry.count >= maxPinAttempts) {
      entry.lockedUntil = now + lockoutMs;
    }
    map.set(key, entry);
    return entry;
  }

  function clearRateLimit(ip, wsId) {
    ipRateLimits.delete(ip);
    wsRateLimits.delete(wsId);
  }

  function getOtherSlot(peerId) {
    return peerId === 'host' ? 'guest' : 'host';
  }

  function detachClientFromRoom(ws, permanentLeave = false) {
    const meta = ws._peerMeta;
    if (!meta || !meta.roomCode || !meta.peerId) return;

    const room = rooms.get(meta.roomCode);
    meta.roomCode = null;
    if (!room) return;

    const slot = room.peers[meta.peerId];
    if (!slot || slot.ws !== ws) return;

    const otherId = getOtherSlot(meta.peerId);
    const otherSlot = room.peers[otherId];

    if (permanentLeave) {
      if (meta.peerId === 'host') {
        if (otherSlot?.ws) {
          sendJson(otherSlot.ws, {
            type: 'room-closed',
            reason: 'Host ended the session.',
          });
          if (otherSlot.ws._peerMeta) {
            otherSlot.ws._peerMeta.roomCode = null;
          }
        }
        rooms.delete(room.code);
        return;
      }
      // Guest left explicitly: keep room or close cleanly depending on state
      room.peers.guest = null;
      room.lockedToTwo = false;
      room.pairedAt = null;
      room.createdAt = Date.now(); // restart pairing window for host
      if (otherSlot?.ws) {
        sendJson(otherSlot.ws, {
          type: 'peer-left',
          peerId: 'guest',
          permanent: true,
        });
      }
      return;
    }

    // Transient disconnect (tab refresh / brief Wi-Fi drop): preserve slot for sessionToken rejoin
    slot.ws = null;
    slot.connected = false;
    slot.disconnectedAt = Date.now();

    const hostUp = Boolean(room.peers.host?.connected);
    const guestUp = Boolean(room.peers.guest?.connected);
    if (!hostUp && !guestUp) {
      room.emptySince = Date.now();
    }

    if (otherSlot?.connected && otherSlot.ws) {
      sendJson(otherSlot.ws, {
        type: 'peer-disconnected',
        peerId: meta.peerId,
        reconnectGraceSeconds: Math.floor(reconnectGraceMs / 1000),
      });
    }
  }

  function handleCreateRoom(ws, msg) {
    const meta = ws._peerMeta;
    if (meta.roomCode) {
      detachClientFromRoom(ws, true);
    }

    const customCode = normalizeRoomCode(msg.roomCode);
    let roomCode;
    if (customCode) {
      if (!/^[A-Z0-9]{4,16}$/.test(customCode)) {
        sendJson(ws, {
          type: 'error',
          code: 'INVALID_ROOM_CODE',
          message: 'Room code must be 4-16 alphanumeric characters.',
        });
        return;
      }
      if (rooms.has(customCode)) {
        sendJson(ws, {
          type: 'error',
          code: 'ROOM_EXISTS',
          message: 'That room code is already in use.',
        });
        return;
      }
      roomCode = customCode;
    } else {
      roomCode = generateUniquePin();
    }

    const rawPasscode = typeof msg.passcode === 'string' ? msg.passcode.trim() : '';
    const hasPasscode = rawPasscode.length > 0;
    const passcodeSalt = hasPasscode ? crypto.randomBytes(16).toString('hex') : null;
    const passcodeHash = hasPasscode ? hashPasscode(passcodeSalt, rawPasscode) : null;

    const tokenBuf = crypto.randomBytes(32);
    const deviceName = sanitizeDeviceName(msg.deviceName, 'Host Device');
    const now = Date.now();

    const room = {
      code: roomCode,
      isNumericPin: /^\d{6}$/.test(roomCode),
      hasPasscode,
      passcodeSalt,
      passcodeHash,
      createdAt: now,
      pairedAt: null,
      lastActivityAt: now,
      emptySince: null,
      lockedToTwo: false,
      peers: {
        host: {
          id: 'host',
          tokenBuf,
          deviceName,
          ws,
          connected: true,
          disconnectedAt: null,
        },
        guest: null,
      },
    };

    rooms.set(roomCode, room);
    meta.roomCode = roomCode;
    meta.peerId = 'host';

    sendJson(ws, {
      type: 'room-created',
      roomCode,
      isNumericPin: room.isNumericPin,
      hasPasscode,
      peerId: 'host',
      sessionToken: tokenBuf.toString('hex'),
      expiresInSeconds: Math.floor(pairingTtlMs / 1000),
    });
  }

  function handleJoinRoom(ws, msg) {
    const meta = ws._peerMeta;
    const now = Date.now();

    const ipRetry = isLockedOut(ipRateLimits, meta.ip, now);
    const wsRetry = isLockedOut(wsRateLimits, meta.wsId, now);
    const retryAfter = Math.max(ipRetry, wsRetry);
    if (retryAfter > 0) {
      sendJson(ws, {
        type: 'error',
        code: 'RATE_LIMITED',
        retryAfterSeconds: retryAfter,
        message: `Too many invalid PIN attempts. Try again in ${retryAfter}s.`,
      });
      return;
    }

    const roomCode = normalizeRoomCode(msg.roomCode || msg.pin);
    if (!roomCode) {
      sendJson(ws, {
        type: 'error',
        code: 'INVALID_PIN',
        message: 'Enter a valid 6-digit PIN or room code.',
      });
      return;
    }

    const room = rooms.get(roomCode);
    if (!room) {
      const ipEntry = recordFailedAttempt(ipRateLimits, meta.ip, now);
      const wsEntry = recordFailedAttempt(wsRateLimits, meta.wsId, now);
      const maxCount = Math.max(ipEntry.count, wsEntry.count);
      if (maxCount >= maxPinAttempts) {
        const retrySec = Math.ceil(lockoutMs / 1000);
        sendJson(ws, {
          type: 'error',
          code: 'RATE_LIMITED',
          retryAfterSeconds: retrySec,
          message: `Too many invalid PIN attempts. Try again in ${retrySec}s.`,
        });
        return;
      }
      sendJson(ws, {
        type: 'error',
        code: 'INVALID_PIN',
        attemptsRemaining: Math.max(0, maxPinAttempts - maxCount),
        message: 'Session not found or expired.',
      });
      return;
    }

    if (room.lockedToTwo || room.peers.guest !== null) {
      sendJson(ws, {
        type: 'error',
        code: 'ROOM_FULL',
        message: 'This session is already locked to 2 paired devices.',
      });
      return;
    }

    if (room.hasPasscode) {
      const candidatePasscode = typeof msg.passcode === 'string' ? msg.passcode.trim() : '';
      if (!candidatePasscode) {
        sendJson(ws, {
          type: 'passcode-required',
          roomCode,
        });
        return;
      }
      if (!verifyPasscode(room.passcodeSalt, room.passcodeHash, candidatePasscode)) {
        const ipEntry = recordFailedAttempt(ipRateLimits, meta.ip, now);
        const wsEntry = recordFailedAttempt(wsRateLimits, meta.wsId, now);
        const maxCount = Math.max(ipEntry.count, wsEntry.count);
        if (maxCount >= maxPinAttempts) {
          const retrySec = Math.ceil(lockoutMs / 1000);
          sendJson(ws, {
            type: 'error',
            code: 'RATE_LIMITED',
            retryAfterSeconds: retrySec,
            message: `Too many invalid passcode attempts. Try again in ${retrySec}s.`,
          });
          return;
        }
        sendJson(ws, {
          type: 'error',
          code: 'INVALID_PASSCODE',
          attemptsRemaining: Math.max(0, maxPinAttempts - maxCount),
          message: 'Incorrect room passcode.',
        });
        return;
      }
    }

    if (meta.roomCode && meta.roomCode !== roomCode) {
      detachClientFromRoom(ws, true);
    }

    clearRateLimit(meta.ip, meta.wsId);

    const tokenBuf = crypto.randomBytes(32);
    const deviceName = sanitizeDeviceName(msg.deviceName, 'Joined Device');

    room.peers.guest = {
      id: 'guest',
      tokenBuf,
      deviceName,
      ws,
      connected: true,
      disconnectedAt: null,
    };
    room.lockedToTwo = true;
    room.pairedAt = now;
    room.lastActivityAt = now;
    room.emptySince = null;

    meta.roomCode = roomCode;
    meta.peerId = 'guest';

    const hostPeer = room.peers.host;
    sendJson(ws, {
      type: 'room-joined',
      roomCode,
      peerId: 'guest',
      sessionToken: tokenBuf.toString('hex'),
      peerDeviceName: hostPeer?.deviceName || 'Host Device',
      peerConnected: Boolean(hostPeer?.connected),
    });

    if (hostPeer?.connected && hostPeer.ws) {
      sendJson(hostPeer.ws, {
        type: 'peer-joined',
        peerId: 'guest',
        deviceName,
      });
    }
  }

  function handleRejoinRoom(ws, msg) {
    const meta = ws._peerMeta;
    const roomCode = normalizeRoomCode(msg.roomCode);
    const peerId = msg.peerId === 'host' || msg.peerId === 'guest' ? msg.peerId : null;
    const sessionToken = msg.sessionToken;

    const room = roomCode ? rooms.get(roomCode) : null;
    const slot = room && peerId ? room.peers[peerId] : null;

    if (!room || !slot || !safeTimingEqualHex(sessionToken, slot.tokenBuf)) {
      sendJson(ws, {
        type: 'rejoin-failed',
        code: 'SESSION_EXPIRED',
        message: 'Previous transfer session is no longer active.',
      });
      return;
    }

    // Replace stale socket if still attached
    if (slot.ws && slot.ws !== ws && slot.ws.readyState === WebSocket.OPEN) {
      slot.ws._peerMeta.roomCode = null;
      slot.ws.close(4001, 'Superseded by reconnect');
    }

    slot.ws = ws;
    slot.connected = true;
    slot.disconnectedAt = null;
    if (msg.deviceName) {
      slot.deviceName = sanitizeDeviceName(msg.deviceName, slot.deviceName);
    }
    room.emptySince = null;
    room.lastActivityAt = Date.now();

    meta.roomCode = roomCode;
    meta.peerId = peerId;

    const otherId = getOtherSlot(peerId);
    const otherSlot = room.peers[otherId];

    sendJson(ws, {
      type: 'room-rejoined',
      roomCode,
      peerId,
      isNumericPin: room.isNumericPin,
      hasPasscode: room.hasPasscode,
      lockedToTwo: room.lockedToTwo,
      peerConnected: Boolean(otherSlot?.connected),
      peerDeviceName: otherSlot?.deviceName || null,
    });

    if (otherSlot?.connected && otherSlot.ws) {
      sendJson(otherSlot.ws, {
        type: 'peer-rejoined',
        peerId,
        deviceName: slot.deviceName,
      });
    }
  }

  function handleSignal(ws, msg) {
    const meta = ws._peerMeta;
    if (!meta.roomCode || !meta.peerId) {
      sendJson(ws, {
        type: 'error',
        code: 'NOT_IN_ROOM',
        message: 'Cannot relay WebRTC signal outside a room.',
      });
      return;
    }

    const room = rooms.get(meta.roomCode);
    if (!room) return;
    room.lastActivityAt = Date.now();

    const targetId = getOtherSlot(meta.peerId);
    const target = room.peers[targetId];
    if (!target || !target.connected || !target.ws) {
      return;
    }

    sendJson(target.ws, {
      type: 'signal',
      fromPeerId: meta.peerId,
      payload: msg.payload,
    });
  }

  wss.on('connection', (ws, req) => {
    const wsId = crypto.randomUUID();
    const ip = extractClientIp(req, trustProxy);
    ws.isAlive = true;
    ws._peerMeta = {
      wsId,
      ip,
      roomCode: null,
      peerId: null,
    };

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (rawData) => {
      let msg;
      try {
        msg = JSON.parse(rawData.toString());
      } catch {
        sendJson(ws, {
          type: 'error',
          code: 'BAD_JSON',
          message: 'Invalid signaling payload.',
        });
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'create-room':
          handleCreateRoom(ws, msg);
          break;
        case 'join-room':
          handleJoinRoom(ws, msg);
          break;
        case 'rejoin-room':
          handleRejoinRoom(ws, msg);
          break;
        case 'signal':
          handleSignal(ws, msg);
          break;
        case 'leave-room':
          detachClientFromRoom(ws, true);
          sendJson(ws, { type: 'left-room' });
          break;
        case 'ping':
          sendJson(ws, { type: 'pong', ts: Date.now() });
          break;
        default:
          sendJson(ws, {
            type: 'error',
            code: 'UNKNOWN_MESSAGE',
            message: `Unsupported signaling type: ${msg.type}`,
          });
      }
    });

    ws.on('close', () => {
      detachClientFromRoom(ws, false);
      wsRateLimits.delete(wsId);
    });
  });

  // Periodic room expiry, rate-limit GC, and WS heartbeat
  const sweepTimer = setInterval(() => {
    const now = Date.now();

    for (const [code, room] of rooms.entries()) {
      const hostUp = Boolean(room.peers.host?.connected);
      const guestUp = Boolean(room.peers.guest?.connected);

      // Expire unused pairing PINs after 10 minutes
      if (!room.pairedAt && now - room.createdAt >= pairingTtlMs) {
        if (hostUp && room.peers.host.ws) {
          sendJson(room.peers.host.ws, {
            type: 'error',
            code: 'ROOM_EXPIRED',
            message: 'Unused pairing PIN expired after 10 minutes.',
          });
          if (room.peers.host.ws._peerMeta) {
            room.peers.host.ws._peerMeta.roomCode = null;
          }
        }
        rooms.delete(code);
        continue;
      }

      // Clean up abandoned rooms once both peers stay disconnected past grace period
      if (!hostUp && !guestUp && room.emptySince && now - room.emptySince >= reconnectGraceMs) {
        rooms.delete(code);
      }
    }

    for (const [ip, entry] of ipRateLimits.entries()) {
      if (now > entry.lockedUntil && now - entry.windowStart > lockoutMs) {
        ipRateLimits.delete(ip);
      }
    }

    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, sweepIntervalMs);
  sweepTimer.unref();

  async function listen(port = Number(env.PORT) || 3000, host = env.HOST || '0.0.0.0') {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    return {
      port: typeof address === 'object' && address ? address.port : port,
      host: typeof address === 'object' && address ? address.address : host,
    };
  }

  async function close() {
    clearInterval(sweepTimer);
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
    rooms.clear();
    ipRateLimits.clear();
    wsRateLimits.clear();
  }

  return {
    app,
    server,
    wss,
    rooms,
    listen,
    close,
  };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  loadEnvFile();
  const instance = createSignalingServer();
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  instance.listen(port, host).then(({ port: boundPort, host: boundHost }) => {
    const { lanIps } = getPrioritizedLanIps();
    console.log(`P2P Transfer signaling server listening on http://${boundHost}:${boundPort}`);
    console.log(`Local browser URL: http://localhost:${boundPort}`);
    if (lanIps.length > 0) {
      console.log(`Detected LAN IP(s): ${lanIps.map((ip) => `http://${ip}:${boundPort}`).join(', ')}`);
    }
  });
}
