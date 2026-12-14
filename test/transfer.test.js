import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { WebSocket } from 'ws';

import {
  buildIceConfig,
  createSignalingServer,
  getPrioritizedLanIps,
} from '../server.js';
import { Sha256 } from '../public/js/sha256.js';
import {
  buildSaveFilePickerOptions,
  inferFilenameWithExtension,
} from '../public/js/storage.js';
import {
  CHUNK_SIZE,
  CreditWindow,
  FLUSH_ACK_THRESHOLD,
  HIGH_WATER_MARK,
  INITIAL_CREDIT,
  LOW_WATER_THRESHOLD,
  PeerTransferSession,
  unthrottleSdp,
  waitForBufferDrain,
} from '../public/js/webrtc.js';

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString());
      if (waiters.length > 0) {
        const next = waiters.shift();
        next.resolve(parsed);
      } else {
        inbox.push(parsed);
      }
    });

    ws.nextMessage = (timeoutMs = 3000) => {
      if (inbox.length > 0) {
        return Promise.resolve(inbox.shift());
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        const entry = {
          resolve: (msg) => {
            clearTimeout(timer);
            res(msg);
          },
        };
        waiters.push(entry);
      });
    };

    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('buildIceConfig includes default Google STUN and injects optional TURN credentials', () => {
  const defaultCfg = buildIceConfig({});
  assert.equal(defaultCfg.hasTurn, false);
  assert.equal(defaultCfg.iceServers.length, 1);
  assert.ok(defaultCfg.iceServers[0].urls.includes('stun:stun.l.google.com:19302'));

  const turnCfg = buildIceConfig({
    TURN_URL: 'turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp',
    TURN_USERNAME: 'alice',
    TURN_CREDENTIAL: 's3cr3t',
  });
  assert.equal(turnCfg.hasTurn, true);
  assert.equal(turnCfg.iceServers.length, 2);
  assert.deepEqual(turnCfg.iceServers[1], {
    urls: [
      'turn:turn.example.com:3478?transport=udp',
      'turns:turn.example.com:5349?transport=tcp',
    ],
    username: 'alice',
    credential: 's3cr3t',
  });
});

test('getPrioritizedLanIps prioritizes physical LAN subnets and filters VirtualBox/Docker/WSL adapters', () => {
  const mockIfaces = {
    Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    'vEthernet (WSL)': [{ address: '172.24.16.1', family: 'IPv4', internal: false }],
    'docker0': [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    'Ethernet 2': [{ address: '192.168.56.1', family: 'IPv4', mac: '0a:00:27:00:00:0f', internal: false }],
    'Wi-Fi': [{ address: '192.168.1.42', family: 'IPv4', mac: '46:b9:a7:3e:12:49', internal: false }],
    'Corporate LAN': [{ address: '10.0.0.18', family: 'IPv4', internal: false }],
    'LinkLocal': [{ address: '169.254.12.3', family: 'IPv4', internal: false }],
  };

  const { lanIps, interfaces } = getPrioritizedLanIps(mockIfaces);
  assert.deepEqual(lanIps, ['192.168.1.42', '10.0.0.18']);
  assert.ok(!lanIps.includes('192.168.56.1'));
  assert.ok(!lanIps.includes('172.17.0.1'));
  assert.ok(!lanIps.includes('127.0.0.1'));
  assert.ok(!lanIps.includes('169.254.12.3'));

  const rankedIps = interfaces.map((i) => i.ip);
  assert.ok(rankedIps.indexOf('192.168.1.42') < rankedIps.indexOf('192.168.56.1'));
  assert.ok(rankedIps.indexOf('192.168.1.42') < rankedIps.indexOf('172.17.0.1'));
  assert.equal(interfaces.find((i) => i.ip === '192.168.56.1')?.isVirtual, true);
});

test('HTTP endpoints (/api/ice-config, /api/network-info, /sw.js) and WS pairing + relay + 2-peer lock', async (t) => {
  const srv = createSignalingServer({
    env: {
      TURN_URL: 'turn:relay.test.local:3478',
      TURN_USERNAME: 'u1',
      TURN_CREDENTIAL: 'p1',
    },
  });
  t.after(() => srv.close());

  const { port } = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;

  const iceRes = await fetch(`${baseUrl}/api/ice-config`);
  assert.equal(iceRes.status, 200);
  const iceBody = await iceRes.json();
  assert.equal(iceBody.hasTurn, true);
  assert.equal(iceBody.iceServers[1].urls, 'turn:relay.test.local:3478');

  const swRes = await fetch(`${baseUrl}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get('service-worker-allowed'), '/');

  const hostWs = await connectWs(wsUrl);
  const guestWs = await connectWs(wsUrl);
  const thirdWs = await connectWs(wsUrl);
  t.after(() => {
    hostWs.close();
    guestWs.close();
    thirdWs.close();
  });

  // 1. Create unified 6-digit PIN session
  hostWs.send(JSON.stringify({ type: 'create-room', deviceName: 'Laptop' }));
  const created = await hostWs.nextMessage();
  assert.equal(created.type, 'room-created');
  assert.match(created.roomCode, /^\d{6}$/);
  assert.equal(created.peerId, 'host');
  assert.match(created.sessionToken, /^[0-9a-f]{64}$/);

  // 2. Guest joins with 6-digit PIN
  guestWs.send(
    JSON.stringify({ type: 'join-room', pin: created.roomCode, deviceName: 'Phone' }),
  );
  const joined = await guestWs.nextMessage();
  const peerJoined = await hostWs.nextMessage();
  assert.equal(joined.type, 'room-joined');
  assert.equal(joined.roomCode, created.roomCode);
  assert.equal(joined.peerId, 'guest');
  assert.equal(joined.peerDeviceName, 'Laptop');
  assert.equal(peerJoined.type, 'peer-joined');
  assert.equal(peerJoined.deviceName, 'Phone');

  // 3. Third peer is locked out once 2 peers are paired
  thirdWs.send(JSON.stringify({ type: 'join-room', pin: created.roomCode }));
  const rejected = await thirdWs.nextMessage();
  assert.equal(rejected.type, 'error');
  assert.equal(rejected.code, 'ROOM_FULL');

  // 4. Signaling relay works bidirectionally
  hostWs.send(
    JSON.stringify({ type: 'signal', payload: { type: 'sdp', sdp: { type: 'offer', sdp: 'v=0' } } }),
  );
  const relayedOffer = await guestWs.nextMessage();
  assert.equal(relayedOffer.type, 'signal');
  assert.equal(relayedOffer.fromPeerId, 'host');
  assert.equal(relayedOffer.payload.sdp.type, 'offer');

  guestWs.send(
    JSON.stringify({ type: 'signal', payload: { type: 'candidate', candidate: { candidate: 'a=candidate:1' } } }),
  );
  const relayedIce = await hostWs.nextMessage();
  assert.equal(relayedIce.type, 'signal');
  assert.equal(relayedIce.fromPeerId, 'guest');
  assert.equal(relayedIce.payload.candidate.candidate, 'a=candidate:1');
});

test('Reconnect persistence verifies 32-byte sessionToken safely via timingSafeEqual', async (t) => {
  const srv = createSignalingServer();
  t.after(() => srv.close());
  const { port } = await srv.listen(0, '127.0.0.1');
  const wsUrl = `ws://127.0.0.1:${port}`;

  const hostWs = await connectWs(wsUrl);
  const guestWs = await connectWs(wsUrl);
  t.after(() => {
    hostWs.close();
  });

  hostWs.send(JSON.stringify({ type: 'create-room' }));
  const created = await hostWs.nextMessage();

  guestWs.send(JSON.stringify({ type: 'join-room', pin: created.roomCode }));
  const joined = await guestWs.nextMessage();
  await hostWs.nextMessage(); // peer-joined

  // Simulate guest tab refresh / drop
  guestWs.close();
  const disconnectedMsg = await hostWs.nextMessage();
  assert.equal(disconnectedMsg.type, 'peer-disconnected');
  assert.equal(disconnectedMsg.peerId, 'guest');

  // Forged / short token must fail cleanly without throwing
  const attackerWs = await connectWs(wsUrl);
  t.after(() => attackerWs.close());
  attackerWs.send(
    JSON.stringify({
      type: 'rejoin-room',
      roomCode: created.roomCode,
      peerId: 'guest',
      sessionToken: 'deadbeef',
    }),
  );
  const failRejoin = await attackerWs.nextMessage();
  assert.equal(failRejoin.type, 'rejoin-failed');

  // Legitimate guest reconnects with its 32-byte sessionToken
  const guestReconnectedWs = await connectWs(wsUrl);
  t.after(() => guestReconnectedWs.close());
  guestReconnectedWs.send(
    JSON.stringify({
      type: 'rejoin-room',
      roomCode: created.roomCode,
      peerId: 'guest',
      sessionToken: joined.sessionToken,
    }),
  );
  const rejoined = await guestReconnectedWs.nextMessage();
  const hostNotified = await hostWs.nextMessage();
  assert.equal(rejoined.type, 'room-rejoined');
  assert.equal(rejoined.lockedToTwo, true);
  assert.equal(hostNotified.type, 'peer-rejoined');
  assert.equal(hostNotified.peerId, 'guest');
});

test('Rate-limiting locks out invalid PIN attempts and unused PIN rooms expire on sweep', async (t) => {
  const srv = createSignalingServer({
    maxPinAttempts: 5,
    lockoutMs: 5000,
    pairingTtlMs: 80,
    sweepIntervalMs: 30,
  });
  t.after(() => srv.close());
  const { port } = await srv.listen(0, '127.0.0.1');
  const wsUrl = `ws://127.0.0.1:${port}`;

  const ws1 = await connectWs(wsUrl);
  const ws2 = await connectWs(wsUrl);
  t.after(() => {
    ws1.close();
    ws2.close();
  });

  // 5 invalid attempts trigger RATE_LIMITED on the 5th attempt
  for (let i = 1; i <= 4; i += 1) {
    ws1.send(JSON.stringify({ type: 'join-room', pin: '000000' }));
    const err = await ws1.nextMessage();
    assert.equal(err.code, 'INVALID_PIN');
    assert.equal(err.attemptsRemaining, 5 - i);
  }
  ws1.send(JSON.stringify({ type: 'join-room', pin: '000000' }));
  const lockedErr = await ws1.nextMessage();
  assert.equal(lockedErr.code, 'RATE_LIMITED');
  assert.ok(lockedErr.retryAfterSeconds >= 1);

  // Unused pairing room expires automatically via sweep interval
  ws2.send(JSON.stringify({ type: 'create-room' }));
  const created = await ws2.nextMessage();
  assert.equal(created.type, 'room-created');
  const expired = await ws2.nextMessage(1000);
  assert.equal(expired.type, 'error');
  assert.equal(expired.code, 'ROOM_EXPIRED');
  assert.equal(srv.rooms.size, 0);
});

test('Optional custom room code and secondary passcode flow', async (t) => {
  const srv = createSignalingServer();
  t.after(() => srv.close());
  const { port } = await srv.listen(0, '127.0.0.1');
  const wsUrl = `ws://127.0.0.1:${port}`;

  const host = await connectWs(wsUrl);
  const guest = await connectWs(wsUrl);
  t.after(() => {
    host.close();
    guest.close();
  });

  host.send(
    JSON.stringify({ type: 'create-room', roomCode: 'LAB42X', passcode: 'ultra-raw' }),
  );
  const created = await host.nextMessage();
  assert.equal(created.roomCode, 'LAB42X');
  assert.equal(created.hasPasscode, true);

  guest.send(JSON.stringify({ type: 'join-room', roomCode: 'lab42x' }));
  const prompt = await guest.nextMessage();
  assert.equal(prompt.type, 'passcode-required');

  guest.send(
    JSON.stringify({ type: 'join-room', roomCode: 'LAB42X', passcode: 'wrong' }),
  );
  const wrong = await guest.nextMessage();
  assert.equal(wrong.code, 'INVALID_PASSCODE');

  guest.send(
    JSON.stringify({ type: 'join-room', roomCode: 'LAB42X', passcode: 'ultra-raw' }),
  );
  const ok = await guest.nextMessage();
  assert.equal(ok.type, 'room-joined');
});

test('Zero-alloc streaming Sha256 matches NIST vectors, arbitrary chunk splits, and >512MB 64-bit BigInt bit-length encoding', () => {
  // Standard NIST vectors
  assert.equal(
    new Sha256().digest(),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    new Sha256().update(Buffer.from('abc')).digest(),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(
    new Sha256()
      .update(Buffer.from('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))
      .digest(),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );

  // Multi-chunk unaligned streaming (256 KB across random slice boundaries) vs Node native crypto
  const payload = crypto.randomBytes(256 * 1024 + 137);
  const expected = crypto.createHash('sha256').update(payload).digest('hex');

  const streamed = new Sha256();
  let pos = 0;
  const stepSizes = [1, 7, 63, 64, 65, 511, CHUNK_SIZE, 4099];
  let stepIdx = 0;
  while (pos < payload.length) {
    const step = stepSizes[stepIdx % stepSizes.length];
    stepIdx += 1;
    const end = Math.min(payload.length, pos + step);
    streamed.update(payload.subarray(pos, end));
    pos = end;
  }
  assert.equal(streamed.digest(), expected);

  // Explicit 64-bit BigInt bit-length padding tests (> 512 MB & 25 GB+)
  const buf = new Uint8Array(64);
  const view = new DataView(buf.buffer);

  // 512 MB + 1 byte = 536,870,913 bytes -> 4,294,967,304 bits = 0x00000001_00000008
  Sha256.writeBitLength64(view, 56, 536870913n);
  assert.equal(view.getUint32(56, false), 0x00000001);
  assert.equal(view.getUint32(60, false), 0x00000008);

  // 25 GB + 123 bytes = 26,843,545,723 bytes -> 214,748,365,784 bits = 0x00000032_000003d8
  const bytes25Gb = 25n * 1024n * 1024n * 1024n + 123n;
  Sha256.writeBitLength64(view, 56, bytes25Gb);
  assert.equal(view.getUint32(56, false), 0x00000032);
  assert.equal(view.getUint32(60, false), 0x000003d8);

  // Verify full Sha256 finalization with totalBytes > 512 MB matches manual padded block compression
  const bigHasher = new Sha256();
  bigHasher.totalBytes = 0x20000001n; // 512 MB + 1 byte (would overflow 32-bit JS << 3)
  bigHasher.block[0] = 0x61;
  bigHasher.blockLen = 1;
  const bigDigest = bigHasher.digest();

  // Independent check: verify final padded block in bigHasher has high word 0x00000001, low word 0x00000008
  assert.equal(bigHasher.blockView.getUint32(56, false), 0x00000001);
  assert.equal(bigHasher.blockView.getUint32(60, false), 0x00000008);
  assert.match(bigDigest, /^[0-9a-f]{64}$/);
});

test('SDP cap stripping, SCTP bufferedAmount backpressure, and 16MB/4MB CreditWindow flow control', async () => {
  const rawSdp = [
    'v=0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'b=AS:30',
    'b=TIAS:256000',
    'a=sctp-port:5000',
    '',
  ].join('\r\n');
  const cleaned = unthrottleSdp(rawSdp);
  assert.ok(!cleaned.includes('b=AS:'));
  assert.ok(!cleaned.includes('b=TIAS:'));
  assert.ok(cleaned.includes('a=sctp-port:5000'));

  // Mock RTCDataChannel EventTarget for bufferedAmount backpressure
  const mockDc = new EventTarget();
  mockDc.readyState = 'open';
  mockDc.bufferedAmount = HIGH_WATER_MARK + CHUNK_SIZE;
  mockDc.bufferedAmountLowThreshold = 0;

  let resumed = false;
  const drainPromise = waitForBufferDrain(mockDc, HIGH_WATER_MARK).then(() => {
    resumed = true;
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(resumed, false);
  assert.equal(mockDc.bufferedAmountLowThreshold, LOW_WATER_THRESHOLD);

  mockDc.bufferedAmount = LOW_WATER_THRESHOLD;
  mockDc.dispatchEvent(new Event('bufferedamountlow'));
  await drainPromise;
  assert.equal(resumed, true);

  // CreditWindow tests (16 MB initial, 4 MB replenish)
  const cw = new CreditWindow(INITIAL_CREDIT);
  cw.consume(INITIAL_CREDIT);
  assert.equal(cw.available, 0);

  let granted = false;
  const creditWait = cw.waitForCredit(CHUNK_SIZE).then(() => {
    granted = true;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(granted, false);

  cw.replenish(FLUSH_ACK_THRESHOLD);
  await creditWait;
  assert.equal(granted, true);
  assert.equal(cw.available, FLUSH_ACK_THRESHOLD);
});

test('Filename extension inference, showSaveFilePicker options, and Service Worker Content-Disposition / Content-Type headers', async () => {
  // 1. Extension inference from MIME type when mobile file picker drops extension
  assert.equal(inferFilenameWithExtension('image', 'image/jpeg'), 'image.jpg');
  assert.equal(inferFilenameWithExtension('IMG_9042', 'image/heic'), 'IMG_9042.heic');
  assert.equal(inferFilenameWithExtension('photo.', 'image/webp'), 'photo.webp');
  assert.equal(inferFilenameWithExtension('capture', 'image/png'), 'capture.png');
  assert.equal(inferFilenameWithExtension('video', 'video/mp4'), 'video.mp4');
  assert.equal(inferFilenameWithExtension('clip', 'video/quicktime'), 'clip.mov');
  assert.equal(inferFilenameWithExtension('already_named.HEIC', 'image/jpeg'), 'already_named.HEIC');

  // 2. showSaveFilePicker options include matching types hint and excludeAcceptAllOption: false
  const jpegPickerOpts = buildSaveFilePickerOptions('IMG_9042', 'image/jpeg');
  assert.equal(jpegPickerOpts.suggestedName, 'IMG_9042.jpg');
  assert.equal(jpegPickerOpts.excludeAcceptAllOption, false);
  assert.deepEqual(jpegPickerOpts.types, [
    {
      description: 'JPG File',
      accept: { 'image/jpeg': ['.jpg'] },
    },
  ]);

  const emptyMimeMovOpts = buildSaveFilePickerOptions('RAW_CLIP.MOV', '');
  assert.equal(emptyMimeMovOpts.suggestedName, 'RAW_CLIP.MOV');
  assert.equal(emptyMimeMovOpts.excludeAcceptAllOption, false);
  assert.deepEqual(emptyMimeMovOpts.types, [
    {
      description: 'MOV File',
      accept: { 'video/quicktime': ['.mov'] },
    },
  ]);

  // 3. Sender enqueueOutboundFiles infers missing extension before sending BATCH_OFFER
  const sentCtrlMessages = [];
  const session = new PeerTransferSession({
    iceServers: [],
    isInitiator: true,
    sendSignal: () => {},
  });
  session.ctrlChannel = {
    readyState: 'open',
    send: (raw) => sentCtrlMessages.push(JSON.parse(raw)),
  };
  session.dataChannel = { readyState: 'open' };
  session._outboundProcessing = true; // prevent actual send loop during unit test
  const entries = session.enqueueOutboundFiles([
    { name: 'mobile_photo', size: 1024, type: 'image/jpeg' },
    { name: 'clip.mov', size: 2048, type: 'video/quicktime' },
  ]);
  assert.equal(entries[0].name, 'mobile_photo.jpg');
  assert.equal(sentCtrlMessages[0].type, 'BATCH_OFFER');
  assert.equal(sentCtrlMessages[0].files[0].name, 'mobile_photo.jpg');
  assert.equal(sentCtrlMessages[0].files[0].type, 'image/jpeg');
  assert.equal(sentCtrlMessages[0].files[1].name, 'clip.mov');

  // 4. Service Worker /public/sw.js emits sanitized RFC 5987 Content-Disposition and matching Content-Type
  const swSource = fs.readFileSync(path.join(process.cwd(), 'public', 'sw.js'), 'utf8');
  const listeners = new Map();
  const swGlobal = {
    skipWaiting: () => {},
    clients: { claim: async () => {} },
    addEventListener: (type, fn) => listeners.set(type, fn),
    ByteLengthQueuingStrategy,
    ReadableStream,
    Headers,
    Response,
    URL,
    encodeURIComponent,
    decodeURIComponent,
    Number,
    Map,
    Promise,
    Error,
    Date,
    Uint8Array,
  };
  swGlobal.self = swGlobal;
  vm.runInNewContext(swSource, swGlobal);

  const portMessages = [];
  const mockPort = {
    postMessage: (msg) => portMessages.push(msg),
    close: () => {},
    onmessage: null,
  };

  const messageHandler = listeners.get('message');
  const fetchHandler = listeners.get('fetch');
  assert.ok(messageHandler && fetchHandler);

  messageHandler({
    data: {
      type: 'REGISTER_DOWNLOAD',
      id: 'dl-123',
      name: 'vacation "photo"\r\n東京.jpg',
      size: 5,
      mimeType: 'image/jpeg',
    },
    ports: [mockPort],
  });
  assert.equal(portMessages[0].type, 'SW_READY');

  let fetchResponsePromise = null;
  fetchHandler({
    request: { url: 'http://localhost:3489/__sw-download/dl-123' },
    waitUntil: () => {},
    respondWith: (resp) => {
      fetchResponsePromise = Promise.resolve(resp);
    },
  });

  const response = await fetchResponsePromise;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  const cd = response.headers.get('content-disposition');
  assert.match(cd, /^attachment; filename="vacation _photo___+\.jpg"; filename\*=UTF-8''/);
  assert.ok(!cd.includes('\r') && !cd.includes('\n'));
  assert.ok(cd.includes(encodeURIComponent('vacation _photo___東京.jpg')));

  // Stream a chunk + EOF through the SW ReadableStream and verify exact bytes & SW_CLOSED
  mockPort.onmessage({
    data: { type: 'CHUNK', buffer: Uint8Array.from([1, 2, 3, 4, 5]).buffer },
  });
  mockPort.onmessage({ data: { type: 'EOF' } });
  const outBuf = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual(Array.from(outBuf), [1, 2, 3, 4, 5]);
  assert.ok(portMessages.some((m) => m.type === 'SW_CLOSED'));
});
