import { TactileAudio, TransferStage } from './js/stage.js';
import {
  buildSaveFilePickerOptions,
  createTier1FileWriter,
  createTier2ServiceWorkerWriter,
  createTier3BlobWriter,
  detectReceiverCapabilities,
  ensureServiceWorkerReady,
  inferFilenameWithExtension,
  openUniqueFileInDirectory,
} from './js/storage.js';
import { PeerTransferSession } from './js/webrtc.js';

const SESSION_STORAGE_KEY = 'bitstream_p2p_session';
const THEME_STORAGE_KEY = 'bitstream_theme';

const dom = {
  wsBadge: document.getElementById('ws-badge'),
  iceBadge: document.getElementById('ice-badge'),
  wakeLockBadge: document.getElementById('wakelock-badge'),
  engineBadge: document.getElementById('engine-badge'),
  receiverModeSelect: document.getElementById('receiver-mode-select'),
  lanSelectorRow: document.getElementById('lan-selector-row'),
  lanIpSelect: document.getElementById('lan-ip-select'),
  themeToggleBtn: document.getElementById('theme-toggle-btn'),
  themeIcon: document.getElementById('theme-icon'),
  themeLabel: document.getElementById('theme-label'),
  sfxToggleBtn: document.getElementById('sfx-toggle-btn'),
  sfxLabel: document.getElementById('sfx-label'),

  globalAlert: document.getElementById('global-alert'),
  tier3Warning: document.getElementById('tier3-warning'),
  magnetOverlay: document.getElementById('magnet-overlay'),
  stageCanvas: document.getElementById('transfer-stage'),
  diagnosticsDetail: document.getElementById('diagnostics-detail'),

  pairingView: document.getElementById('pairing-view'),
  workspaceView: document.getElementById('workspace-view'),

  // Host module
  createControls: document.getElementById('create-controls'),
  customRoomInput: document.getElementById('custom-room-input'),
  customPasscodeInput: document.getElementById('custom-passcode-input'),
  createSessionBtn: document.getElementById('create-session-btn'),
  activePinPanel: document.getElementById('active-pin-panel'),
  hostModePinBtn: document.getElementById('host-mode-pin-btn'),
  hostModeQrBtn: document.getElementById('host-mode-qr-btn'),
  hostFlipCard: document.getElementById('host-flip-card'),
  displayPin: document.getElementById('display-pin'),
  displayPinTiles: document.getElementById('display-pin-tiles'),
  pinMetaNote: document.getElementById('pin-meta-note'),
  lanHttpNote: document.getElementById('lan-http-note'),
  qrCanvas: document.getElementById('qr-canvas'),
  copyLinkBtn: document.getElementById('copy-link-btn'),
  cancelSessionBtn: document.getElementById('cancel-session-btn'),
  inviteUrlPreview: document.getElementById('invite-url-preview'),

  // Join module
  joinModePinBtn: document.getElementById('join-mode-pin-btn'),
  joinModeCustomBtn: document.getElementById('join-mode-custom-btn'),
  joinForm: document.getElementById('join-form'),
  joinKeycapsWrap: document.getElementById('join-keycaps-wrap'),
  joinKeycapInputs: Array.from(document.querySelectorAll('#join-keycaps .keycap-input')),
  joinCustomWrap: document.getElementById('join-custom-wrap'),
  joinPinInput: document.getElementById('join-pin-input'),
  joinPasscodeWrap: document.getElementById('join-passcode-wrap'),
  joinPasscodeInput: document.getElementById('join-passcode-input'),
  joinSessionBtn: document.getElementById('join-session-btn'),

  // Workspace
  peerOnlineDot: document.getElementById('peer-online-dot'),
  peerDeviceLabel: document.getElementById('peer-device-label'),
  sessionCodePill: document.getElementById('session-code-pill'),
  peerStatusDetail: document.getElementById('peer-status-detail'),
  leaveRoomBtn: document.getElementById('leave-room-btn'),

  // Sender & Receiver bays
  dropZone: document.getElementById('drop-zone'),
  fileInput: document.getElementById('file-input'),
  pickFilesBtn: document.getElementById('pick-files-btn'),
  outboundCountPill: document.getElementById('outbound-count-pill'),
  outboundList: document.getElementById('outbound-list'),
  receiverEngineSubtitle: document.getElementById('receiver-engine-subtitle'),
  inboundCountPill: document.getElementById('inbound-count-pill'),
  inboundBatchBar: document.getElementById('inbound-batch-bar'),
  batchSummaryLabel: document.getElementById('batch-summary-label'),
  batchSummarySub: document.getElementById('batch-summary-sub'),
  acceptAllSwBtn: document.getElementById('accept-all-sw-btn'),
  saveFolderBtn: document.getElementById('save-folder-btn'),
  inboundEmpty: document.getElementById('inbound-empty'),
  inboundList: document.getElementById('inbound-list'),
};

const audio = new TactileAudio();
const stage = new TransferStage(dom.stageCanvas, {
  onNodeTap: () => audio.playKeyTick(),
});

const appState = {
  ws: null,
  wsReconnectDelay: 800,
  wsReconnectTimer: null,
  wsHeartbeatTimer: null,
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
  lanIps: [],
  roomCode: null,
  isNumericPin: true,
  hasPasscode: false,
  peerId: null,
  sessionToken: null,
  peerDeviceName: null,
  peerConnected: false,
  preferredEngineMode: 'auto',
  joinInputMode: 'pin', // 'pin' | 'custom'
  capabilities: null,
  transferSession: null,
  wakeLockSentinel: null,
  transferActive: false,
  autoJoinPending: null,
  outboundItems: new Map(),
  inboundItems: new Map(),
  inboundOrder: [],
  autoBatchMode: null,
  dragDepth: 0,
};

function detectDeviceName() {
  const ua = navigator.userAgent || '';
  let os = 'Device';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  return `${os} ${browser}`;
}

function getExtensionBadge(filename) {
  const match = String(filename || '').match(/\.([a-z0-9]{1,6})$/i);
  return match ? match[1].toUpperCase() : 'FILE';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = -1;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0.0 MB/s';
  const mbps = bytesPerSec / (1024 * 1024);
  if (mbps >= 10) return `${mbps.toFixed(1)} MB/s`;
  if (mbps >= 0.1) return `${mbps.toFixed(2)} MB/s`;
  return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

function formatPinDisplay(code, isNumeric) {
  if (isNumeric && /^\d{6}$/.test(code)) {
    return `${code.slice(0, 3)} ${code.slice(3)}`;
  }
  return code;
}

function showAlert(message, variant = 'error') {
  if (!message) {
    dom.globalAlert.hidden = true;
    dom.globalAlert.textContent = '';
    dom.globalAlert.className = 'alert-banner';
    return;
  }
  dom.globalAlert.hidden = false;
  dom.globalAlert.textContent = message;
  dom.globalAlert.className = `alert-banner alert-${variant}`;
}

function syncSfxButton() {
  const on = audio.isEnabled();
  dom.sfxToggleBtn.setAttribute('aria-pressed', String(on));
  dom.sfxLabel.textContent = on ? 'SFX: ON' : 'SFX: OFF';
}

function getActiveTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function applyTheme(theme, persist = true) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  stage.setTheme(next);

  const isLight = next === 'light';
  dom.themeToggleBtn.setAttribute('aria-pressed', String(isLight));
  dom.themeIcon.textContent = isLight ? '☀' : '◐';
  dom.themeLabel.textContent = isLight ? 'LIGHT' : 'DARK';

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', isLight ? '#f1f1f4' : '#09090b');
  }

  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors
    }
  }
}

/* ---------- Host Keycap Tiles & 3D Flip Controls ---------- */

function renderHostPinTiles(code, isNumeric) {
  dom.displayPin.textContent = formatPinDisplay(code, isNumeric);
  dom.displayPinTiles.innerHTML = '';

  const chars = String(code || '').split('');
  const compact = chars.length > 6;

  chars.forEach((ch, idx) => {
    if (isNumeric && chars.length === 6 && idx === 3) {
      const dash = document.createElement('span');
      dash.className = 'keycap-dash';
      dash.textContent = '—';
      dash.setAttribute('aria-hidden', 'true');
      dom.displayPinTiles.appendChild(dash);
    }

    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = compact ? 'keycap-tile compact' : 'keycap-tile';
    tile.textContent = ch;
    tile.setAttribute('aria-label', `Code character ${ch}`);
    tile.addEventListener('click', () => {
      pulseKeycap(tile);
      audio.playKeyTick();
      navigator.clipboard?.writeText(code).catch(() => {});
    });
    dom.displayPinTiles.appendChild(tile);
  });
}

function setHostFlipMode(mode) {
  const isQr = mode === 'qr';
  dom.hostFlipCard.classList.toggle('flipped', isQr);
  dom.hostModePinBtn.classList.toggle('active', !isQr);
  dom.hostModeQrBtn.classList.toggle('active', isQr);
  dom.hostModePinBtn.setAttribute('aria-selected', String(!isQr));
  dom.hostModeQrBtn.setAttribute('aria-selected', String(isQr));
}

function pulseKeycap(el) {
  if (!el) return;
  el.classList.remove('pressed');
  void el.offsetWidth;
  el.classList.add('pressed');
  setTimeout(() => el.classList.remove('pressed'), 130);
}

/* ---------- Client 6-Digit Mechanical Keypad + Custom Toggle ---------- */

function setJoinMode(mode) {
  appState.joinInputMode = mode;
  const isCustom = mode === 'custom';
  dom.joinKeycapsWrap.hidden = isCustom;
  dom.joinCustomWrap.hidden = !isCustom;
  dom.joinModePinBtn.classList.toggle('active', !isCustom);
  dom.joinModeCustomBtn.classList.toggle('active', isCustom);
  dom.joinModePinBtn.setAttribute('aria-selected', String(!isCustom));
  dom.joinModeCustomBtn.setAttribute('aria-selected', String(isCustom));
}

function syncKeycapsToHiddenInput() {
  const combined = dom.joinKeycapInputs.map((inp) => inp.value.trim()).join('');
  dom.joinPinInput.value = combined;
  return combined;
}

function populateJoinCode(rawCode) {
  const clean = String(rawCode || '').trim().replace(/[\s-]+/g, '').toUpperCase();
  if (/^\d{1,6}$/.test(clean)) {
    setJoinMode('pin');
    dom.joinKeycapInputs.forEach((inp, idx) => {
      inp.value = clean[idx] || '';
      if (clean[idx]) {
        setTimeout(() => pulseKeycap(inp), idx * 35);
      }
    });
    dom.joinPinInput.value = clean;
  } else {
    setJoinMode('custom');
    dom.joinPinInput.value = clean;
  }
}

function extractJoinCodeFromPaste(rawText) {
  const trimmed = String(rawText || '').trim();
  const urlMatch = trimmed.match(/[?&](?:pin|room)=([A-Za-z0-9]+)/i);
  if (urlMatch) return urlMatch[1].toUpperCase();
  return trimmed.replace(/[\s-]+/g, '').toUpperCase();
}

function getActiveJoinCode() {
  if (appState.joinInputMode === 'custom') {
    return dom.joinPinInput.value;
  }
  return syncKeycapsToHiddenInput();
}

/* ---------- Session Persistence & Capabilities ---------- */

function saveSessionState() {
  if (!appState.roomCode || !appState.peerId || !appState.sessionToken) return;
  try {
    sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        roomCode: appState.roomCode,
        peerId: appState.peerId,
        sessionToken: appState.sessionToken,
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function clearSavedSession() {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

function getSavedSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.roomCode && parsed?.peerId && parsed?.sessionToken) {
      return parsed;
    }
  } catch {
    // Ignore
  }
  return null;
}

function refreshCapabilitiesUi() {
  const caps = detectReceiverCapabilities(appState.preferredEngineMode);
  appState.capabilities = caps;

  const tier1Opt = dom.receiverModeSelect.querySelector('option[value="tier1"]');
  const tier2Opt = dom.receiverModeSelect.querySelector('option[value="tier2"]');
  if (tier1Opt) tier1Opt.disabled = !caps.hasFileSystemAccess;
  if (tier2Opt) tier2Opt.disabled = !caps.hasServiceWorker;

  if (caps.engine === 'tier1') {
    dom.engineBadge.textContent = 'TIER 1: DISK PICKER';
    dom.engineBadge.className = 'badge badge-green';
    dom.receiverEngineSubtitle.textContent = 'Tier 1: FileSystemWritableFileStream directly to disk';
    dom.tier3Warning.hidden = true;
  } else if (caps.engine === 'tier2') {
    dom.engineBadge.textContent = 'TIER 2: SW STREAM';
    dom.engineBadge.className = 'badge badge-blue';
    dom.receiverEngineSubtitle.textContent = 'Tier 2: Service Worker ReadableStream to native Download Manager';
    dom.tier3Warning.hidden = true;
  } else {
    dom.engineBadge.textContent = 'TIER 3: BLOB FALLBACK';
    dom.engineBadge.className = 'badge badge-amber';
    dom.receiverEngineSubtitle.textContent = 'Tier 3: In-memory Blob fallback (HTTPS required for streaming)';
    dom.tier3Warning.hidden = false;
  }

  updateInboundBatchBar();
}

async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || appState.wakeLockSentinel) return;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    appState.wakeLockSentinel = sentinel;
    dom.wakeLockBadge.hidden = false;
    sentinel.addEventListener('release', () => {
      if (appState.wakeLockSentinel === sentinel) {
        appState.wakeLockSentinel = null;
        dom.wakeLockBadge.hidden = true;
      }
    });
  } catch {
    // Non-fatal if OS/battery saver rejects wake lock
  }
}

async function releaseWakeLock() {
  const sentinel = appState.wakeLockSentinel;
  if (!sentinel) return;
  appState.wakeLockSentinel = null;
  dom.wakeLockBadge.hidden = true;
  try {
    await sentinel.release();
  } catch {
    // Ignore
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && appState.transferActive) {
    acquireWakeLock();
  }
});

/* ---------- LAN IP & QR Code Generation ---------- */

function isLocalhostHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function isIpv4Literal(hostname) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname);
}

function populateLanSelector() {
  const host = window.location.hostname;
  const shouldExposeLanTargets =
    (isLocalhostHost(host) || isIpv4Literal(host)) && appState.lanIps.length > 0;

  if (!shouldExposeLanTargets) {
    dom.lanSelectorRow.hidden = true;
    dom.lanHttpNote.hidden = true;
    return;
  }

  dom.lanIpSelect.innerHTML = '';
  for (const ip of appState.lanIps) {
    const opt = document.createElement('option');
    opt.value = ip;
    opt.textContent = `${ip} (Wi-Fi / LAN)`;
    dom.lanIpSelect.appendChild(opt);
  }
  if (!appState.lanIps.includes(host)) {
    const currentOpt = document.createElement('option');
    currentOpt.value = host;
    currentOpt.textContent = isLocalhostHost(host) ? `${host} (This device)` : `${host} (Current)`;
    dom.lanIpSelect.appendChild(currentOpt);
  }

  dom.lanSelectorRow.hidden = false;
  updateLanHttpNotice();
}

function updateLanHttpNotice() {
  const selectedHost = dom.lanIpSelect.value;
  const isHttpLan =
    window.location.protocol === 'http:' &&
    selectedHost &&
    !isLocalhostHost(selectedHost);
  dom.lanHttpNote.hidden = !isHttpLan;
}

function buildInviteUrl() {
  if (!appState.roomCode) return window.location.origin;

  let baseOrigin = window.location.origin;
  const host = window.location.hostname;
  if ((isLocalhostHost(host) || isIpv4Literal(host)) && dom.lanIpSelect.value) {
    const portSuffix = window.location.port ? `:${window.location.port}` : '';
    baseOrigin = `${window.location.protocol}//${dom.lanIpSelect.value}${portSuffix}`;
  }

  const paramName = appState.isNumericPin ? 'pin' : 'room';
  return `${baseOrigin}/?${paramName}=${encodeURIComponent(appState.roomCode)}`;
}

function renderQrCode() {
  if (!appState.roomCode) return;
  const url = buildInviteUrl();
  dom.inviteUrlPreview.textContent = `Mobile Link: ${url}`;
  dom.inviteUrlPreview.hidden = false;
  dom.qrCanvas.innerHTML = '';

  if (typeof window.QRCode === 'function') {
    new window.QRCode(dom.qrCanvas, {
      text: url,
      width: 142,
      height: 142,
      colorDark: '#09090b',
      colorLight: '#ffffff',
      correctLevel: window.QRCode.CorrectLevel.M,
    });
  } else {
    dom.qrCanvas.textContent = `QR unavailable offline. Code: ${appState.roomCode}`;
  }
}

function setUiMode(mode) {
  if (mode === 'workspace') {
    dom.pairingView.hidden = true;
    dom.workspaceView.hidden = false;
  } else {
    dom.pairingView.hidden = false;
    dom.workspaceView.hidden = true;
  }
}

function sendWs(payload) {
  if (!appState.ws || appState.ws.readyState !== WebSocket.OPEN) {
    showAlert('Signaling server is disconnected. Reconnecting…', 'warning');
    return false;
  }
  appState.ws.send(JSON.stringify(payload));
  return true;
}

/* ---------- WebRTC Peer Transfer Session ---------- */

function initPeerTransferSession(isInitiator) {
  if (appState.transferSession) {
    appState.transferSession.destroy();
  }

  appState.transferSession = new PeerTransferSession({
    iceServers: appState.iceServers,
    isInitiator,
    sendSignal: (payload) => sendWs({ type: 'signal', payload }),
    callbacks: {
      onConnectionState: (state) => {
        if (state === 'connected') {
          dom.peerOnlineDot.classList.add('online');
          dom.peerStatusDetail.textContent = 'WebRTC DataChannels active (ordered, unthrottled)';
          stage.setState('paired');
        } else if (state === 'connecting' || state === 'new') {
          dom.peerOnlineDot.classList.remove('online');
          dom.peerStatusDetail.textContent = 'Negotiating P2P WebRTC connection…';
        } else {
          dom.peerOnlineDot.classList.remove('online');
          dom.peerStatusDetail.textContent = `WebRTC state: ${state}`;
        }
      },
      onChannelsReady: () => {
        dom.peerOnlineDot.classList.add('online');
        dom.peerStatusDetail.textContent = 'Connected — ready for bit-exact multi-GB transfers';
        showAlert(null);
        stage.setState('paired');
        audio.playLockChime();
      },
      onChannelsClosed: (reason) => {
        dom.peerOnlineDot.classList.remove('online');
        dom.peerStatusDetail.textContent = reason || 'DataChannels closed';
        stage.setState('waiting');
      },
      onDiagnostics: (diag) => {
        dom.iceBadge.hidden = false;
        dom.iceBadge.textContent = diag.mode === 'p2p'
          ? 'P2P DIRECT'
          : diag.mode === 'relay'
            ? 'TURN RELAY'
            : diag.label.toUpperCase();
        dom.iceBadge.title = diag.label;
        if (diag.mode === 'p2p') {
          dom.iceBadge.className = 'badge badge-green';
        } else if (diag.mode === 'relay') {
          dom.iceBadge.className = 'badge badge-amber';
        } else {
          dom.iceBadge.className = 'badge badge-neutral';
        }
        dom.diagnosticsDetail.textContent = diag.detail
          ? `ICE // ${diag.detail.toUpperCase()}`
          : 'DTLS 1.3 · ORDERED SCTP';
      },
      onTransferActivityChange: (active) => {
        appState.transferActive = active;
        if (active) {
          acquireWakeLock();
        } else {
          releaseWakeLock();
          if (stage.state === 'transferring') {
            stage.setState(appState.peerConnected ? 'paired' : 'waiting');
          }
        }
      },
      onOutboundQueued: (entries) => {
        for (const entry of entries) {
          createMediaCartridge('outbound', entry);
        }
        updateQueueCounters();
      },
      onOutboundState: (fileId, state) => {
        updateCartridgeState('outbound', fileId, state);
      },
      onOutboundProgress: (telemetry) => {
        updateCartridgeProgress('outbound', telemetry.fileId, telemetry.transferredBytes, telemetry.totalBytes, telemetry.speedBps, telemetry.etaSeconds);
        stage.updateThroughput(telemetry.speedBps, 'outbound');
      },
      onOutboundComplete: (result) => {
        updateCartridgeComplete('outbound', result.fileId, result.match, result.senderSha256, result.totalBytes);
        if (result.match) {
          stage.triggerVerifiedPulse('outbound');
          audio.playVerifyChord();
        }
      },
      onOutboundAborted: (fileId, reason) => {
        updateCartridgeAborted('outbound', fileId, reason);
        audio.playAbortTick();
      },
      onInboundBatchOffer: (batchId, files) => {
        for (const fileMeta of files) {
          createMediaCartridge('inbound', { ...fileMeta, batchId });
        }
        updateQueueCounters();
        updateInboundActions();
        updateInboundBatchBar();
      },
      onInboundState: (fileId, state) => {
        updateCartridgeState('inbound', fileId, state);
      },
      onInboundProgress: (telemetry) => {
        updateCartridgeProgress('inbound', telemetry.fileId, telemetry.receivedBytes, telemetry.totalBytes, telemetry.speedBps, telemetry.etaSeconds);
        stage.updateThroughput(telemetry.speedBps, 'inbound');
      },
      onInboundComplete: (result) => {
        updateCartridgeComplete('inbound', result.fileId, result.match, result.receiverSha256, result.totalBytes);
        if (result.match) {
          stage.triggerVerifiedPulse('inbound');
          audio.playVerifyChord();
        }
        maybeAutoAcceptNextFile(result.fileId);
      },
      onInboundAborted: (fileId, reason) => {
        updateCartridgeAborted('inbound', fileId, reason);
        updateInboundActions();
        updateInboundBatchBar();
        audio.playAbortTick();
      },
      onError: (err) => {
        showAlert(err?.message || 'WebRTC connection error', 'error');
      },
    },
  });

  appState.transferSession.start();
}

/* ---------- Unified Media Cartridge Rendering ---------- */

function createMediaCartridge(direction, meta) {
  const isInbound = direction === 'inbound';
  if (isInbound) dom.inboundEmpty.hidden = true;

  const card = document.createElement('div');
  card.className = 'cartridge-card';
  card.dataset.fileId = meta.fileId;

  const extLabel = getExtensionBadge(meta.name);
  const initialStatus = isInbound ? 'Waiting Approval' : 'Queued';
  const statusClass = isInbound ? 'badge-amber' : 'badge-neutral';

  card.innerHTML = `
    <div class="cartridge-head">
      <div class="cartridge-identity">
        <div class="ext-chip">${extLabel}</div>
        <div>
          <div class="file-name"></div>
          <div class="file-size">${formatBytes(meta.size)}</div>
        </div>
      </div>
      <span class="badge ${statusClass}" data-role="status">${initialStatus}</span>
    </div>
    <div class="progress-track">
      <div class="progress-fill" data-role="bar"></div>
    </div>
    <div class="telemetry-row">
      <span data-role="bytes">0 B / ${formatBytes(meta.size)} (0%)</span>
      <span data-role="speed">--</span>
      <span data-role="eta">ETA: --</span>
    </div>
    <div class="file-card-actions">
      <div class="action-row" data-role="verify-group" hidden>
        <span class="verify-stamp" data-role="stamp">SHA-256 VERIFIED</span>
        <button class="hash-pill" type="button" data-role="hash" title="Click to copy SHA-256"></button>
      </div>
      <div class="action-row" data-role="btn-group">
        ${isInbound
          ? `<button class="btn btn-sm btn-primary" type="button" data-role="accept">Accept File</button>
             <button class="btn btn-sm btn-danger-ghost" type="button" data-role="decline">Decline</button>
             <button class="btn btn-sm btn-danger-ghost" type="button" data-role="cancel" hidden>Abort</button>`
          : `<button class="btn btn-sm btn-danger-ghost" type="button" data-role="cancel">Cancel</button>`
        }
      </div>
    </div>
  `;

  card.querySelector('.file-name').textContent = meta.name;

  const hashBtn = card.querySelector('[data-role="hash"]');
  hashBtn.addEventListener('click', () => {
    const fullHash = hashBtn.dataset.fullHash;
    if (fullHash) {
      navigator.clipboard?.writeText(fullHash).catch(() => {});
      audio.playKeyTick();
    }
  });

  const cancelBtn = card.querySelector('[data-role="cancel"]');
  if (isInbound) {
    const acceptBtn = card.querySelector('[data-role="accept"]');
    const declineBtn = card.querySelector('[data-role="decline"]');

    acceptBtn.addEventListener('click', () => acceptSingleInboundFile(meta.fileId));
    declineBtn.addEventListener('click', () => {
      const item = appState.inboundItems.get(meta.fileId);
      if (item) item.state = 'declined';
      appState.transferSession?.declineInboundFile(meta.fileId, 'Declined by receiver');
    });
    cancelBtn.addEventListener('click', () => {
      appState.transferSession?.abortInboundFile(meta.fileId, 'Aborted by receiver', true);
    });

    dom.inboundList.appendChild(card);
    appState.inboundOrder.push(meta.fileId);
    appState.inboundItems.set(meta.fileId, {
      batchId: meta.batchId,
      meta,
      state: 'pending',
      engineUsed: null,
      card,
      statusEl: card.querySelector('[data-role="status"]'),
      barEl: card.querySelector('[data-role="bar"]'),
      bytesEl: card.querySelector('[data-role="bytes"]'),
      speedEl: card.querySelector('[data-role="speed"]'),
      etaEl: card.querySelector('[data-role="eta"]'),
      verifyGroupEl: card.querySelector('[data-role="verify-group"]'),
      stampEl: card.querySelector('[data-role="stamp"]'),
      hashEl: hashBtn,
      acceptEl: acceptBtn,
      declineEl: declineBtn,
      cancelEl: cancelBtn,
    });
  } else {
    cancelBtn.addEventListener('click', () => {
      appState.transferSession?.abortOutboundFile(meta.fileId, 'Cancelled by sender', true);
    });

    dom.outboundList.prepend(card);
    appState.outboundItems.set(meta.fileId, {
      entry: meta,
      card,
      statusEl: card.querySelector('[data-role="status"]'),
      barEl: card.querySelector('[data-role="bar"]'),
      bytesEl: card.querySelector('[data-role="bytes"]'),
      speedEl: card.querySelector('[data-role="speed"]'),
      etaEl: card.querySelector('[data-role="eta"]'),
      verifyGroupEl: card.querySelector('[data-role="verify-group"]'),
      stampEl: card.querySelector('[data-role="stamp"]'),
      hashEl: hashBtn,
      cancelEl: cancelBtn,
    });
  }
}

function getCartridgeItem(direction, fileId) {
  return direction === 'inbound'
    ? appState.inboundItems.get(fileId)
    : appState.outboundItems.get(fileId);
}

function updateCartridgeState(direction, fileId, state) {
  const item = getCartridgeItem(direction, fileId);
  if (!item) return;

  if (direction === 'inbound') {
    item.state = state;
  }

  if (state === 'awaiting-accept') {
    item.statusEl.textContent = 'Awaiting Receiver';
    item.statusEl.className = 'badge badge-amber';
  } else if (state === 'transferring') {
    if (direction === 'inbound') {
      const engineTag =
        item.engineUsed === 'tier1'
          ? 'TIER 1 DISK'
          : item.engineUsed === 'tier2'
            ? 'TIER 2 SW'
            : 'TIER 3 BLOB';
      item.statusEl.textContent = `STREAMING · ${engineTag}`;
    } else {
      item.statusEl.textContent = 'STREAMING';
    }
    item.statusEl.className = 'badge badge-blue';
  } else if (state === 'verifying') {
    item.statusEl.textContent = 'VERIFYING SHA-256…';
    item.statusEl.className = 'badge badge-blue';
  }
}

function updateCartridgeProgress(direction, fileId, currentBytes, totalBytes, speedBps, etaSeconds) {
  const item = getCartridgeItem(direction, fileId);
  if (!item) return;
  const pct = totalBytes === 0 ? 100 : Math.min(100, (currentBytes / totalBytes) * 100);
  item.barEl.style.width = `${pct.toFixed(1)}%`;
  item.bytesEl.textContent = `${formatBytes(currentBytes)} / ${formatBytes(totalBytes)} (${pct.toFixed(1)}%)`;
  item.speedEl.textContent = formatSpeed(speedBps);
  item.etaEl.textContent = `ETA: ${formatEta(etaSeconds)}`;
}

function updateCartridgeComplete(direction, fileId, match, sha256, totalBytes) {
  const item = getCartridgeItem(direction, fileId);
  if (!item) return;
  if (direction === 'inbound') {
    item.state = match ? 'verified' : 'mismatch';
    item.acceptEl.hidden = true;
    item.declineEl.hidden = true;
  }
  item.cancelEl.hidden = true;
  item.barEl.style.width = '100%';
  item.barEl.classList.add(match ? 'verified' : 'error');
  item.bytesEl.textContent = `${formatBytes(totalBytes)} / ${formatBytes(totalBytes)} (100%)`;
  item.etaEl.textContent = direction === 'inbound' ? 'Saved' : 'Done';

  if (match) {
    item.card.classList.add('verified');
    item.statusEl.textContent = 'Verified Bit-Exact Match';
    item.statusEl.className = 'badge badge-green';
    item.stampEl.textContent = 'SHA-256 VERIFIED';
  } else {
    item.statusEl.textContent = 'Checksum Mismatch';
    item.statusEl.className = 'badge badge-red';
    item.stampEl.textContent = 'HASH MISMATCH';
  }

  item.verifyGroupEl.hidden = false;
  item.hashEl.dataset.fullHash = sha256;
  item.hashEl.textContent = `${sha256.slice(0, 14)}…${sha256.slice(-8)}`;
  updateQueueCounters();
}

function updateCartridgeAborted(direction, fileId, reason) {
  const item = getCartridgeItem(direction, fileId);
  if (!item) return;
  if (direction === 'inbound') {
    item.state = 'aborted';
    item.acceptEl.hidden = true;
    item.declineEl.hidden = true;
  }
  item.cancelEl.hidden = true;
  item.barEl.classList.add('error');
  item.statusEl.textContent = reason || 'Cancelled';
  item.statusEl.className = 'badge badge-red';
  item.etaEl.textContent = '--';
  updateQueueCounters();
}

/* ---------- Inbound Acceptance & Batch Helpers ---------- */

function getPendingInboundItems() {
  const pending = [];
  for (const id of appState.inboundOrder) {
    const item = appState.inboundItems.get(id);
    if (item && item.state === 'pending') pending.push(item);
  }
  return pending;
}

function hasActiveInboundTransfer() {
  for (const item of appState.inboundItems.values()) {
    if (item.state === 'preparing' || item.state === 'transferring' || item.state === 'verifying') {
      return true;
    }
  }
  return false;
}

function updateInboundActions() {
  const activeBusy = hasActiveInboundTransfer();
  const pending = getPendingInboundItems();
  const headId = pending[0]?.meta.fileId;

  for (const item of pending) {
    const isFront = !activeBusy && item.meta.fileId === headId;
    item.acceptEl.hidden = false;
    item.acceptEl.disabled = !isFront;
    item.acceptEl.textContent = isFront ? 'Accept File' : 'Queued Next';
    item.declineEl.hidden = false;
    item.cancelEl.hidden = true;
  }
}

function updateInboundBatchBar() {
  const pending = getPendingInboundItems();
  const caps = appState.capabilities || detectReceiverCapabilities(appState.preferredEngineMode);

  if (pending.length <= 1 || hasActiveInboundTransfer()) {
    dom.inboundBatchBar.hidden = true;
    return;
  }

  const totalBatchBytes = pending.reduce((sum, item) => sum + item.meta.size, 0);
  dom.batchSummaryLabel.textContent = `${pending.length} cartridges queued (${formatBytes(totalBatchBytes)})`;

  dom.acceptAllSwBtn.hidden = caps.engine !== 'tier2';
  dom.saveFolderBtn.hidden = !(caps.engine === 'tier1' && caps.hasDirectoryPicker);

  if (dom.acceptAllSwBtn.hidden && dom.saveFolderBtn.hidden) {
    dom.batchSummarySub.textContent = 'Accept files sequentially as each completes.';
  } else if (!dom.saveFolderBtn.hidden) {
    dom.batchSummarySub.textContent = 'Save every cartridge into one folder without extra prompts.';
  } else {
    dom.batchSummarySub.textContent = 'Stream all cartridges sequentially through Service Worker.';
  }

  dom.inboundBatchBar.hidden = false;
}

async function openWriterForFile(meta, autoMode = null) {
  const mimeType = meta.type || meta.mimeType || 'application/octet-stream';
  const resolvedName = inferFilenameWithExtension(meta.name, mimeType);
  const onFlushed = (bytes) => {
    appState.transferSession?.reportInboundFlushedBytes(meta.fileId, bytes);
  };

  if (autoMode?.type === 'dir' && autoMode.dirHandle) {
    const handle = await openUniqueFileInDirectory(autoMode.dirHandle, resolvedName, mimeType);
    return createTier1FileWriter(handle, { onFlushed });
  }

  const engine = autoMode?.type === 'sw' ? 'tier2' : appState.capabilities.engine;

  if (engine === 'tier1') {
    const pickerOptions = buildSaveFilePickerOptions(resolvedName, mimeType);
    let fileHandle;
    try {
      fileHandle = await window.showSaveFilePicker(pickerOptions);
    } catch (err) {
      if (err?.name === 'TypeError' && pickerOptions.types) {
        fileHandle = await window.showSaveFilePicker({
          suggestedName: pickerOptions.suggestedName,
          excludeAcceptAllOption: false,
        });
      } else {
        throw err;
      }
    }
    return createTier1FileWriter(fileHandle, { onFlushed });
  }

  if (engine === 'tier2') {
    return createTier2ServiceWorkerWriter({
      id: meta.fileId,
      name: resolvedName,
      size: meta.size,
      mimeType,
      onFlushed,
      onCancel: () => {
        appState.transferSession?.abortInboundFile(meta.fileId, 'Cancelled in download manager', true);
      },
    });
  }

  return createTier3BlobWriter({
    name: resolvedName,
    mimeType,
    onFlushed,
  });
}

async function acceptSingleInboundFile(fileId, autoMode = null) {
  const item = appState.inboundItems.get(fileId);
  if (!item || item.state !== 'pending' || !appState.transferSession) return;

  item.state = 'preparing';
  item.acceptEl.disabled = true;
  item.statusEl.textContent = 'Opening Stream…';
  item.statusEl.className = 'badge badge-blue';
  updateInboundActions();
  updateInboundBatchBar();

  try {
    const writer = await openWriterForFile(item.meta, autoMode);
    item.engineUsed = writer.engine;
    item.acceptEl.hidden = true;
    item.declineEl.hidden = true;
    item.cancelEl.hidden = false;

    appState.transferSession.acceptInboundFile(item.meta, writer);
  } catch (err) {
    if (err?.name === 'AbortError') {
      item.state = 'pending';
      item.statusEl.textContent = 'Waiting Approval';
      item.statusEl.className = 'badge badge-amber';
      appState.autoBatchMode = null;
    } else if (autoMode) {
      item.state = 'pending';
      item.statusEl.textContent = 'Click Accept to Continue';
      item.statusEl.className = 'badge badge-amber';
      appState.autoBatchMode = null;
      showAlert('Browser paused automatic batch download. Click "Accept File" (or allow multiple downloads) to continue.', 'warning');
    } else {
      item.state = 'error';
      item.statusEl.textContent = err?.message || 'Storage error';
      item.statusEl.className = 'badge badge-red';
      showAlert(err?.message || 'Could not initialize file writer.', 'error');
      appState.transferSession.declineInboundFile(fileId, 'Writer failed');
    }
    updateInboundActions();
    updateInboundBatchBar();
  }
}

async function maybeAutoAcceptNextFile() {
  if (!appState.autoBatchMode) {
    updateInboundActions();
    updateInboundBatchBar();
    return;
  }
  const pending = getPendingInboundItems();
  if (pending.length === 0) {
    appState.autoBatchMode = null;
    updateInboundActions();
    updateInboundBatchBar();
    return;
  }
  await acceptSingleInboundFile(pending[0].meta.fileId, appState.autoBatchMode);
}

function updateQueueCounters() {
  dom.outboundCountPill.textContent = `${appState.outboundItems.size} QUEUED`;
  dom.inboundCountPill.textContent = `${appState.inboundItems.size} INCOMING`;
}

function resetTransferUi() {
  appState.outboundItems.clear();
  appState.inboundItems.clear();
  appState.inboundOrder = [];
  appState.autoBatchMode = null;
  dom.outboundList.innerHTML = '';
  dom.inboundList.innerHTML = '';
  dom.inboundEmpty.hidden = false;
  dom.inboundBatchBar.hidden = true;
  updateQueueCounters();
}

function enterActiveSessionUi({ roomCode, isNumericPin, peerDeviceName, peerConnected }) {
  appState.roomCode = roomCode;
  appState.isNumericPin = isNumericPin;
  appState.peerDeviceName = peerDeviceName;
  appState.peerConnected = peerConnected;

  dom.sessionCodePill.textContent = `${isNumericPin ? 'PIN' : 'ROOM'}: ${formatPinDisplay(roomCode, isNumericPin)}`;
  dom.peerDeviceLabel.textContent = peerDeviceName
    ? `Paired with ${peerDeviceName}`
    : 'Paired Session';

  stage.setPeerInfo(peerDeviceName || 'PEER DEVICE', peerConnected);
  stage.setState(peerConnected ? 'paired' : 'waiting');

  if (peerConnected) {
    dom.peerOnlineDot.classList.add('online');
  } else {
    dom.peerOnlineDot.classList.remove('online');
    dom.peerStatusDetail.textContent = 'Waiting for peer to reconnect…';
  }

  setUiMode('workspace');
}

function resetToPairingUi() {
  clearSavedSession();
  appState.transferSession?.destroy();
  appState.transferSession = null;
  appState.roomCode = null;
  appState.peerId = null;
  appState.sessionToken = null;
  appState.peerDeviceName = null;
  appState.peerConnected = false;
  appState.transferActive = false;
  releaseWakeLock();
  resetTransferUi();

  stage.setPeerInfo(null, false);
  stage.setState('waiting');

  dom.activePinPanel.hidden = true;
  dom.inviteUrlPreview.hidden = true;
  dom.createControls.hidden = false;
  setHostFlipMode('pin');
  dom.joinPasscodeWrap.hidden = true;
  dom.joinPasscodeInput.value = '';
  dom.iceBadge.hidden = true;
  dom.diagnosticsDetail.textContent = 'DTLS 1.3 · ORDERED SCTP';
  setUiMode('pairing');
}

/* ---------- WebSocket Signaling Lifecycle ---------- */

function handleWsMessage(msg) {
  if (!msg || typeof msg.type !== 'string') return;

  switch (msg.type) {
    case 'room-created': {
      showAlert(null);
      appState.roomCode = msg.roomCode;
      appState.isNumericPin = Boolean(msg.isNumericPin);
      appState.hasPasscode = Boolean(msg.hasPasscode);
      appState.peerId = msg.peerId;
      appState.sessionToken = msg.sessionToken;
      saveSessionState();

      dom.createControls.hidden = true;
      dom.activePinPanel.hidden = false;
      renderHostPinTiles(msg.roomCode, appState.isNumericPin);
      setHostFlipMode('pin');
      dom.pinMetaNote.textContent = msg.hasPasscode
        ? 'Passcode protected · Locks to 2 peers · Expires in 10 min'
        : 'Locked to 2 peers · Click any keycap to copy · Expires in 10 min';
      populateLanSelector();
      renderQrCode();
      stage.setState('waiting');
      stage.triggerRipple(12);
      audio.playKeyTick();
      break;
    }

    case 'room-joined': {
      showAlert(null);
      appState.peerId = msg.peerId;
      appState.sessionToken = msg.sessionToken;
      saveSessionState();
      enterActiveSessionUi({
        roomCode: msg.roomCode,
        isNumericPin: /^\d{6}$/.test(msg.roomCode),
        peerDeviceName: msg.peerDeviceName,
        peerConnected: msg.peerConnected,
      });
      initPeerTransferSession(false);
      break;
    }

    case 'peer-joined': {
      showAlert(null);
      enterActiveSessionUi({
        roomCode: appState.roomCode,
        isNumericPin: appState.isNumericPin,
        peerDeviceName: msg.deviceName,
        peerConnected: true,
      });
      initPeerTransferSession(true);
      break;
    }

    case 'room-rejoined': {
      showAlert(null);
      appState.roomCode = msg.roomCode;
      appState.isNumericPin = Boolean(msg.isNumericPin);
      appState.hasPasscode = Boolean(msg.hasPasscode);
      appState.peerId = msg.peerId;
      saveSessionState();

      if (msg.lockedToTwo) {
        enterActiveSessionUi({
          roomCode: msg.roomCode,
          isNumericPin: appState.isNumericPin,
          peerDeviceName: msg.peerDeviceName || 'Paired Device',
          peerConnected: msg.peerConnected,
        });
        initPeerTransferSession(msg.peerId === 'host');
      } else {
        dom.createControls.hidden = true;
        dom.activePinPanel.hidden = false;
        renderHostPinTiles(msg.roomCode, appState.isNumericPin);
        populateLanSelector();
        renderQrCode();
      }
      break;
    }

    case 'peer-rejoined': {
      showAlert('Peer reconnected — restoring P2P DataChannels…', 'info');
      dom.peerDeviceLabel.textContent = `Paired with ${msg.deviceName || 'Peer'}`;
      dom.peerOnlineDot.classList.add('online');
      stage.setPeerInfo(msg.deviceName || 'Peer', true);
      stage.setState('paired');
      initPeerTransferSession(appState.peerId === 'host');
      break;
    }

    case 'peer-disconnected': {
      dom.peerOnlineDot.classList.remove('online');
      dom.peerStatusDetail.textContent = 'Peer disconnected — waiting for auto-rejoin…';
      stage.setPeerInfo(appState.peerDeviceName || 'Peer', false);
      stage.setState('waiting');
      showAlert('Peer temporarily disconnected. Waiting for automatic reconnect…', 'warning');
      break;
    }

    case 'peer-left': {
      showAlert('The other device left the session.', 'warning');
      appState.transferSession?.destroy();
      appState.transferSession = null;
      resetTransferUi();
      stage.setPeerInfo(null, false);
      stage.setState('waiting');
      if (appState.peerId === 'host') {
        setUiMode('pairing');
        dom.createControls.hidden = true;
        dom.activePinPanel.hidden = false;
      } else {
        resetToPairingUi();
      }
      break;
    }

    case 'room-closed': {
      showAlert(msg.reason || 'Session closed by host.', 'warning');
      resetToPairingUi();
      break;
    }

    case 'rejoin-failed': {
      clearSavedSession();
      if (appState.autoJoinPending) {
        const pin = appState.autoJoinPending;
        appState.autoJoinPending = null;
        joinSession(pin);
      }
      break;
    }

    case 'passcode-required': {
      dom.joinPasscodeWrap.hidden = false;
      dom.joinPasscodeInput.focus();
      showAlert('This room requires its secondary passcode to join.', 'info');
      break;
    }

    case 'signal': {
      appState.transferSession?.handleRemoteSignal(msg.payload).catch((err) => {
        showAlert(err?.message || 'Signaling negotiation failed', 'error');
      });
      break;
    }

    case 'left-room': {
      resetToPairingUi();
      break;
    }

    case 'error': {
      if (msg.code === 'ROOM_EXPIRED') {
        resetToPairingUi();
      }
      showAlert(msg.message || 'Signaling error occurred.', 'error');
      audio.playAbortTick();
      break;
    }

    case 'pong':
    default:
      break;
  }
}

function connectWebSocket() {
  if (appState.ws && (appState.ws.readyState === WebSocket.OPEN || appState.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${wsProto}//${window.location.host}`);
  appState.ws = ws;

  ws.onopen = () => {
    appState.wsReconnectDelay = 800;
    dom.wsBadge.textContent = 'SIGNALING: ONLINE';
    dom.wsBadge.className = 'badge badge-green';

    if (appState.wsHeartbeatTimer) clearInterval(appState.wsHeartbeatTimer);
    appState.wsHeartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 20000);

    const params = new URLSearchParams(window.location.search);
    const urlCode = (params.get('pin') || params.get('room') || '').trim();
    const saved = getSavedSession();

    if (saved && (!urlCode || saved.roomCode === urlCode.toUpperCase())) {
      appState.autoJoinPending = urlCode || null;
      sendWs({
        type: 'rejoin-room',
        roomCode: saved.roomCode,
        peerId: saved.peerId,
        sessionToken: saved.sessionToken,
        deviceName: detectDeviceName(),
      });
    } else if (urlCode) {
      populateJoinCode(urlCode);
      joinSession(urlCode);
    }
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleWsMessage(msg);
  };

  ws.onclose = () => {
    if (appState.wsHeartbeatTimer) {
      clearInterval(appState.wsHeartbeatTimer);
      appState.wsHeartbeatTimer = null;
    }
    dom.wsBadge.textContent = 'SIGNALING: RECONNECTING';
    dom.wsBadge.className = 'badge badge-amber';

    clearTimeout(appState.wsReconnectTimer);
    const delay = appState.wsReconnectDelay;
    appState.wsReconnectDelay = Math.min(8000, appState.wsReconnectDelay * 1.5);
    appState.wsReconnectTimer = setTimeout(connectWebSocket, delay);
  };
}

function joinSession(codeRaw, passcode = '') {
  const normalized = (codeRaw || '').trim().replace(/[\s-]+/g, '').toUpperCase();
  if (!normalized) {
    showAlert('Enter a 6-digit PIN or room code.', 'error');
    audio.playAbortTick();
    return;
  }
  sendWs({
    type: 'join-room',
    roomCode: normalized,
    passcode,
    deviceName: detectDeviceName(),
  });
}

function queueFilesForTransfer(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  if (!appState.transferSession || !appState.transferSession.isReady()) {
    showAlert('Wait until the P2P DataChannel is connected before sending files.', 'warning');
    audio.playAbortTick();
    return;
  }
  audio.playKeyTick();
  appState.transferSession.enqueueOutboundFiles(files);
}

/* ---------- Mechanical Keycap Keypad Wiring ---------- */

dom.joinKeycapInputs.forEach((inp, idx) => {
  inp.addEventListener('input', (event) => {
    const raw = (event.target.value || '').replace(/\D/g, '');
    if (raw.length > 1) {
      populateJoinCode(raw);
      audio.playKeyTick();
      return;
    }
    inp.value = raw;
    syncKeycapsToHiddenInput();
    if (raw) {
      pulseKeycap(inp);
      audio.playKeyTick();
      if (idx < dom.joinKeycapInputs.length - 1) {
        dom.joinKeycapInputs[idx + 1].focus();
      }
    }
  });

  inp.addEventListener('keydown', (event) => {
    if (event.key === 'Backspace' && !inp.value && idx > 0) {
      const prev = dom.joinKeycapInputs[idx - 1];
      prev.value = '';
      prev.focus();
      syncKeycapsToHiddenInput();
      pulseKeycap(prev);
      audio.playKeyTick();
      event.preventDefault();
    } else if (event.key === 'ArrowLeft' && idx > 0) {
      dom.joinKeycapInputs[idx - 1].focus();
    } else if (event.key === 'ArrowRight' && idx < dom.joinKeycapInputs.length - 1) {
      dom.joinKeycapInputs[idx + 1].focus();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      dom.joinForm.requestSubmit();
    }
  });

  inp.addEventListener('paste', (event) => {
    event.preventDefault();
    const pasted = event.clipboardData?.getData('text') || '';
    const extracted = extractJoinCodeFromPaste(pasted);
    if (extracted) {
      populateJoinCode(extracted);
      audio.playKeyTick();
    }
  });
});

/* ---------- Magnetic Window Drag Portal ---------- */

function hasFileDrag(event) {
  const types = event.dataTransfer?.types;
  return types && Array.from(types).includes('Files');
}

window.addEventListener('dragenter', (event) => {
  if (!hasFileDrag(event)) return;
  event.preventDefault();
  appState.dragDepth += 1;
  dom.magnetOverlay.hidden = false;
  dom.dropZone.classList.add('drag-active');
  stage.setMagnetCursor(event.clientX, event.clientY, true);
});

window.addEventListener('dragover', (event) => {
  if (!hasFileDrag(event)) return;
  event.preventDefault();
  stage.setMagnetCursor(event.clientX, event.clientY, true);
});

window.addEventListener('dragleave', (event) => {
  if (!hasFileDrag(event)) return;
  appState.dragDepth = Math.max(0, appState.dragDepth - 1);
  if (appState.dragDepth === 0) {
    dom.magnetOverlay.hidden = true;
    dom.dropZone.classList.remove('drag-active');
    stage.setMagnetCursor(0, 0, false);
  }
});

window.addEventListener('drop', (event) => {
  if (!hasFileDrag(event)) return;
  event.preventDefault();
  appState.dragDepth = 0;
  dom.magnetOverlay.hidden = true;
  dom.dropZone.classList.remove('drag-active');
  stage.setMagnetCursor(0, 0, false);
  if (event.dataTransfer?.files?.length) {
    queueFilesForTransfer(event.dataTransfer.files);
  }
});

/* ---------- UI Event Listeners ---------- */

dom.themeToggleBtn.addEventListener('click', () => {
  const nextTheme = getActiveTheme() === 'light' ? 'dark' : 'light';
  applyTheme(nextTheme, true);
  audio.playKeyTick();
});

dom.sfxToggleBtn.addEventListener('click', () => {
  audio.setEnabled(!audio.isEnabled());
  syncSfxButton();
});

dom.hostModePinBtn.addEventListener('click', () => {
  setHostFlipMode('pin');
  audio.playKeyTick();
});

dom.hostModeQrBtn.addEventListener('click', () => {
  setHostFlipMode('qr');
  audio.playKeyTick();
});

dom.joinModePinBtn.addEventListener('click', () => {
  setJoinMode('pin');
  audio.playKeyTick();
  dom.joinKeycapInputs[0]?.focus();
});

dom.joinModeCustomBtn.addEventListener('click', () => {
  setJoinMode('custom');
  audio.playKeyTick();
  dom.joinPinInput.focus();
});

dom.createSessionBtn.addEventListener('click', () => {
  showAlert(null);
  sendWs({
    type: 'create-room',
    roomCode: dom.customRoomInput.value.trim(),
    passcode: dom.customPasscodeInput.value.trim(),
    deviceName: detectDeviceName(),
  });
});

dom.lanIpSelect.addEventListener('change', () => {
  updateLanHttpNotice();
  renderQrCode();
});

dom.copyLinkBtn.addEventListener('click', async () => {
  const url = buildInviteUrl();
  audio.playKeyTick();
  try {
    await navigator.clipboard.writeText(url);
    const prev = dom.copyLinkBtn.textContent;
    dom.copyLinkBtn.textContent = 'Copied Link!';
    setTimeout(() => {
      dom.copyLinkBtn.textContent = prev;
    }, 1600);
  } catch {
    showAlert(`Invite Link: ${url}`, 'info');
  }
});

dom.cancelSessionBtn.addEventListener('click', () => {
  audio.playKeyTick();
  sendWs({ type: 'leave-room' });
  resetToPairingUi();
});

dom.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  showAlert(null);
  audio.playKeyTick();
  joinSession(getActiveJoinCode(), dom.joinPasscodeInput.value);
});

dom.leaveRoomBtn.addEventListener('click', () => {
  audio.playKeyTick();
  sendWs({ type: 'leave-room' });
  resetToPairingUi();
});

dom.receiverModeSelect.addEventListener('change', () => {
  appState.preferredEngineMode = dom.receiverModeSelect.value;
  refreshCapabilitiesUi();
  audio.playKeyTick();
});

dom.acceptAllSwBtn.addEventListener('click', async () => {
  const pending = getPendingInboundItems();
  if (pending.length === 0) return;
  audio.playKeyTick();
  appState.autoBatchMode = { type: 'sw' };
  await acceptSingleInboundFile(pending[0].meta.fileId, appState.autoBatchMode);
});

dom.saveFolderBtn.addEventListener('click', async () => {
  const pending = getPendingInboundItems();
  if (pending.length === 0 || !('showDirectoryPicker' in window)) return;
  audio.playKeyTick();
  try {
    const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    appState.autoBatchMode = { type: 'dir', dirHandle };
    await acceptSingleInboundFile(pending[0].meta.fileId, appState.autoBatchMode);
  } catch (err) {
    if (err?.name !== 'AbortError') {
      showAlert(err?.message || 'Could not open selected folder.', 'error');
    }
  }
});

dom.pickFilesBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  dom.fileInput.click();
});

dom.dropZone.addEventListener('click', () => {
  dom.fileInput.click();
});

dom.dropZone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    dom.fileInput.click();
  }
});

dom.fileInput.addEventListener('change', () => {
  if (dom.fileInput.files?.length) {
    queueFilesForTransfer(dom.fileInput.files);
    dom.fileInput.value = '';
  }
});

/* ---------- Bootstrap ---------- */

async function bootstrap() {
  applyTheme(getActiveTheme(), false);
  syncSfxButton();
  stage.setLocalInfo(detectDeviceName());
  refreshCapabilitiesUi();

  if ('serviceWorker' in navigator && window.isSecureContext) {
    ensureServiceWorkerReady().catch(() => {});
  }

  try {
    const [iceRes, netRes] = await Promise.all([
      fetch('/api/ice-config'),
      fetch('/api/network-info'),
    ]);
    if (iceRes.ok) {
      const iceData = await iceRes.json();
      if (Array.isArray(iceData.iceServers) && iceData.iceServers.length > 0) {
        appState.iceServers = iceData.iceServers;
      }
    }
    if (netRes.ok) {
      const netData = await netRes.json();
      if (Array.isArray(netData.lanIps)) {
        appState.lanIps = netData.lanIps;
      }
    }
  } catch {
    // Fallback to default Google STUN if config endpoint unreachable
  }

  connectWebSocket();
}

bootstrap();
