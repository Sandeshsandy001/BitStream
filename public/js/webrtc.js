import { Sha256 } from './sha256.js';
import { inferFilenameWithExtension } from './storage.js';

export const CHUNK_SIZE = 16384; // 16 KB
export const HIGH_WATER_MARK = 1048576; // 1 MB
export const LOW_WATER_THRESHOLD = 262144; // 256 KB
export const INITIAL_CREDIT = 16777216; // 16 MB
export const FLUSH_ACK_THRESHOLD = 4194304; // 4 MB

/**
 * Remove default low SDP bandwidth caps (b=AS / b=TIAS / b=CT) so DataChannel throughput is uncapped.
 */
export function unthrottleSdp(sdp) {
  if (typeof sdp !== 'string') return sdp;
  return sdp.replace(/^b=(?:AS|TIAS|CT):.*\r?\n/gim, '');
}

/**
 * Pause an async send loop until dataChannel.bufferedAmount drains below threshold,
 * cleanly unwinding on channel close, error, or AbortSignal.
 */
export function waitForBufferDrain(
  dataChannel,
  highWaterMark = HIGH_WATER_MARK,
  signal = null,
) {
  if (!dataChannel || dataChannel.readyState !== 'open') {
    return Promise.reject(new Error('DataChannel is not open'));
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Transfer aborted', 'AbortError'));
  }
  if (dataChannel.bufferedAmount <= highWaterMark) {
    return Promise.resolve();
  }

  dataChannel.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      dataChannel.removeEventListener('bufferedamountlow', onLow);
      dataChannel.removeEventListener('close', onClose);
      dataChannel.removeEventListener('error', onError);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('DataChannel closed while draining buffer'));
    };
    const onError = () => {
      cleanup();
      reject(new Error('DataChannel error while draining buffer'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Transfer aborted', 'AbortError'));
    };

    dataChannel.addEventListener('bufferedamountlow', onLow, { once: true });
    dataChannel.addEventListener('close', onClose, { once: true });
    dataChannel.addEventListener('error', onError, { once: true });
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    // Guard against synchronous drain right before listener registration
    if (dataChannel.bufferedAmount <= LOW_WATER_THRESHOLD) {
      onLow();
    }
  });
}

/**
 * Credit-based sliding flow controller paired with receiver FLUSH_ACK messages.
 */
export class CreditWindow {
  constructor(initialCredit = INITIAL_CREDIT) {
    this.available = initialCredit;
    this._waiters = [];
  }

  consume(bytes) {
    this.available -= bytes;
  }

  replenish(bytes) {
    if (typeof bytes !== 'number' || bytes <= 0) return;
    this.available += bytes;
    this._flushWaiters();
  }

  waitForCredit(neededBytes, signal = null) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Transfer aborted', 'AbortError'));
    }
    if (this.available >= neededBytes) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const entry = {
        neededBytes,
        resolve: () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (err) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };

      const onAbort = () => {
        const idx = this._waiters.indexOf(entry);
        if (idx >= 0) this._waiters.splice(idx, 1);
        reject(new DOMException('Transfer aborted', 'AbortError'));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._waiters.push(entry);
    });
  }

  abortAll(error = new DOMException('Transfer aborted', 'AbortError')) {
    const waiters = this._waiters.splice(0, this._waiters.length);
    for (const w of waiters) {
      w.reject(error);
    }
  }

  _flushWaiters() {
    while (this._waiters.length > 0 && this.available >= this._waiters[0].neededBytes) {
      const next = this._waiters.shift();
      next.resolve();
    }
  }
}

export async function inspectConnectionDiagnostics(pc) {
  if (!pc || pc.connectionState === 'closed') {
    return { mode: 'disconnected', label: 'Disconnected', detail: '' };
  }

  try {
    const stats = await pc.getStats();
    let selectedPair = null;

    for (const stat of stats.values()) {
      if (stat.type === 'transport' && stat.selectedCandidatePairId) {
        selectedPair = stats.get(stat.selectedCandidatePairId) || null;
        if (selectedPair) break;
      }
    }

    if (!selectedPair) {
      for (const stat of stats.values()) {
        if (
          stat.type === 'candidate-pair' &&
          stat.state === 'succeeded' &&
          (stat.nominated || stat.selected)
        ) {
          selectedPair = stat;
          break;
        }
      }
    }

    if (!selectedPair) {
      return {
        mode: 'connecting',
        label: `ICE: ${pc.iceConnectionState}`,
        detail: '',
      };
    }

    const local = stats.get(selectedPair.localCandidateId);
    const remote = stats.get(selectedPair.remoteCandidateId);
    const localType = local?.candidateType || 'unknown';
    const remoteType = remote?.candidateType || 'unknown';

    if (localType === 'relay' || remoteType === 'relay') {
      return {
        mode: 'relay',
        label: 'Relayed (TURN)',
        detail: `${localType} -> ${remoteType}`,
      };
    }

    return {
      mode: 'p2p',
      label: 'Direct LAN / P2P (Host/Srflx)',
      detail: `${localType} -> ${remoteType}`,
    };
  } catch {
    return { mode: 'unknown', label: 'Stats unavailable', detail: '' };
  }
}

/**
 * Manages the RTCPeerConnection, dual ordered DataChannels (file-ctrl & file-data),
 * sequential multi-file outbound queue, and streaming inbound files.
 */
export class PeerTransferSession {
  constructor({ iceServers, isInitiator, sendSignal, callbacks }) {
    this.iceServers = iceServers || [];
    this.isInitiator = Boolean(isInitiator);
    this.sendSignal = sendSignal;
    this.callbacks = callbacks || {};

    this.pc = null;
    this.ctrlChannel = null;
    this.dataChannel = null;
    this._remoteDescSet = false;
    this._pendingIceCandidates = [];
    this._channelsReadyEmitted = false;
    this._statsTimer = null;

    // Outbound state
    this._outboundQueue = [];
    this._outboundProcessing = false;
    this._activeOutbound = null;
    this._pendingAcceptResolvers = new Map(); // fileId -> { resolve, reject }
    this._preAcceptedFiles = new Map(); // fileId -> acceptMsg (if FILE_ACCEPT arrives early)
    this._preRejectedFiles = new Map(); // fileId -> rejectMsg
    this._pendingVerifyResolvers = new Map(); // fileId -> { resolve, reject }

    // Inbound state
    this._inboundQueue = new Map(); // fileId -> metadata
    this._activeInbound = null;
  }

  start() {
    this.closePeerConnectionOnly();

    this.pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
    });
    this._remoteDescSet = false;
    this._pendingIceCandidates = [];
    this._channelsReadyEmitted = false;

    this.pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal({ type: 'candidate', candidate: event.candidate });
      }
    };

    this.pc.onconnectionstatechange = () => {
      const state = this.pc?.connectionState || 'closed';
      this.callbacks.onConnectionState?.(state);

      if (state === 'connected') {
        this._startStatsPolling();
      } else if (state === 'failed') {
        this._stopStatsPolling();
        if (this.isInitiator) {
          this.restartIce().catch(() => {});
        }
      } else if (state === 'closed' || state === 'disconnected') {
        if (state === 'closed') this._stopStatsPolling();
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      const iceState = this.pc?.iceConnectionState;
      if (iceState === 'connected' || iceState === 'completed') {
        this._pollDiagnostics();
      }
    };

    if (this.isInitiator) {
      this._bindCtrlChannel(this.pc.createDataChannel('file-ctrl', { ordered: true }));
      this._bindDataChannel(this.pc.createDataChannel('file-data', { ordered: true }));
      this._createAndSendOffer().catch((err) => this.callbacks.onError?.(err));
    } else {
      this.pc.ondatachannel = (event) => {
        if (event.channel.label === 'file-ctrl') {
          this._bindCtrlChannel(event.channel);
        } else if (event.channel.label === 'file-data') {
          this._bindDataChannel(event.channel);
        }
      };
    }
  }

  async restartIce() {
    if (!this.pc || !this.isInitiator) return;
    const offer = await this.pc.createOffer({ iceRestart: true });
    await this._setLocalDescriptionUnthrottled(offer);
    this.sendSignal({
      type: 'sdp',
      sdp: {
        type: offer.type,
        sdp: unthrottleSdp(this.pc.localDescription?.sdp || offer.sdp),
      },
    });
  }

  async _createAndSendOffer() {
    if (!this.pc) return;
    const offer = await this.pc.createOffer();
    await this._setLocalDescriptionUnthrottled(offer);
    this.sendSignal({
      type: 'sdp',
      sdp: {
        type: offer.type,
        sdp: unthrottleSdp(this.pc.localDescription?.sdp || offer.sdp),
      },
    });
  }

  async _setLocalDescriptionUnthrottled(desc) {
    const munged = { type: desc.type, sdp: unthrottleSdp(desc.sdp) };
    try {
      await this.pc.setLocalDescription(munged);
    } catch {
      await this.pc.setLocalDescription(desc);
    }
  }

  async handleRemoteSignal(payload) {
    if (!payload) return;
    if (!this.pc) {
      this.start();
    }

    if (payload.type === 'sdp' && payload.sdp) {
      const remoteSdp = {
        type: payload.sdp.type,
        sdp: unthrottleSdp(payload.sdp.sdp),
      };

      await this.pc.setRemoteDescription(new RTCSessionDescription(remoteSdp));
      this._remoteDescSet = true;

      while (this._pendingIceCandidates.length > 0) {
        const candidate = this._pendingIceCandidates.shift();
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
      }

      if (remoteSdp.type === 'offer') {
        const answer = await this.pc.createAnswer();
        await this._setLocalDescriptionUnthrottled(answer);
        this.sendSignal({
          type: 'sdp',
          sdp: {
            type: answer.type,
            sdp: unthrottleSdp(this.pc.localDescription?.sdp || answer.sdp),
          },
        });
      }
      return;
    }

    if (payload.type === 'candidate' && payload.candidate) {
      if (!this._remoteDescSet) {
        this._pendingIceCandidates.push(payload.candidate);
      } else {
        await this.pc.addIceCandidate(new RTCIceCandidate(payload.candidate)).catch(() => {});
      }
    }
  }

  _bindCtrlChannel(channel) {
    this.ctrlChannel = channel;
    channel.onopen = () => this._checkChannelsOpen();
    channel.onclose = () => this._handleChannelInterrupted('Control channel closed');
    channel.onerror = () => this._handleChannelInterrupted('Control channel error');
    channel.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this._handleCtrlMessage(msg);
    };
  }

  _bindDataChannel(channel) {
    this.dataChannel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;
    channel.onopen = () => this._checkChannelsOpen();
    channel.onclose = () => this._handleChannelInterrupted('Data channel closed');
    channel.onerror = () => this._handleChannelInterrupted('Data channel error');
    channel.onmessage = (event) => {
      this._handleDataChunk(event.data);
    };
  }

  _checkChannelsOpen() {
    if (
      !this._channelsReadyEmitted &&
      this.ctrlChannel?.readyState === 'open' &&
      this.dataChannel?.readyState === 'open'
    ) {
      this._channelsReadyEmitted = true;
      this.callbacks.onChannelsReady?.();
      this._pollDiagnostics();
      this._processOutboundQueue();
    }
  }

  _handleChannelInterrupted(reason) {
    if (this._activeOutbound) {
      this.abortOutboundFile(this._activeOutbound.fileId, reason, false);
    }
    if (this._activeInbound) {
      this.abortInboundFile(this._activeInbound.fileId, reason, false);
    }
    this.callbacks.onChannelsClosed?.(reason);
  }

  _sendCtrl(msg) {
    if (!this.ctrlChannel || this.ctrlChannel.readyState !== 'open') {
      return false;
    }
    this.ctrlChannel.send(JSON.stringify(msg));
    return true;
  }

  isReady() {
    return (
      this.ctrlChannel?.readyState === 'open' &&
      this.dataChannel?.readyState === 'open'
    );
  }

  /**
   * Queue one or more File objects for sequential streaming over file-data.
   */
  enqueueOutboundFiles(files) {
    const batchId = crypto.randomUUID ? crypto.randomUUID() : `batch-${Date.now()}`;
    const entries = files.map((file) => {
      const mimeType = file.type || 'application/octet-stream';
      const resolvedName = inferFilenameWithExtension(file.name, mimeType);
      return {
        batchId,
        fileId: crypto.randomUUID
          ? crypto.randomUUID()
          : `file-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        file,
        name: resolvedName,
        size: file.size,
        type: mimeType,
        mimeType,
        status: 'queued',
      };
    });

    this._outboundQueue.push(...entries);

    this._sendCtrl({
      type: 'BATCH_OFFER',
      batchId,
      files: entries.map((e) => ({
        fileId: e.fileId,
        name: e.name,
        size: e.size,
        type: e.type,
        mimeType: e.mimeType,
      })),
    });

    this.callbacks.onOutboundQueued?.(entries);
    this._processOutboundQueue();
    return entries;
  }

  async _processOutboundQueue() {
    if (this._outboundProcessing || !this.isReady()) return;
    this._outboundProcessing = true;

    try {
      while (this._outboundQueue.length > 0 && this.isReady()) {
        const entry = this._outboundQueue[0];
        if (entry.status === 'cancelled') {
          this._outboundQueue.shift();
          continue;
        }

        await this._sendSingleFile(entry);
        this._outboundQueue.shift();
      }
    } finally {
      this._outboundProcessing = false;
      this.callbacks.onTransferActivityChange?.(this.hasActiveTransfer());
    }
  }

  async _sendSingleFile(entry) {
    const { fileId, file } = entry;
    const abortController = new AbortController();
    const creditWindow = new CreditWindow(INITIAL_CREDIT);

    this._activeOutbound = {
      fileId,
      entry,
      abortController,
      creditWindow,
      startedAt: null,
    };
    this.callbacks.onTransferActivityChange?.(true);

    try {
      entry.status = 'awaiting-accept';
      this.callbacks.onOutboundState?.(fileId, 'awaiting-accept');

      let acceptMsg;
      if (this._preRejectedFiles.has(fileId)) {
        const rejectMsg = this._preRejectedFiles.get(fileId);
        this._preRejectedFiles.delete(fileId);
        throw new DOMException(rejectMsg.reason || 'Declined by receiver', 'AbortError');
      } else if (this._preAcceptedFiles.has(fileId)) {
        acceptMsg = this._preAcceptedFiles.get(fileId);
        this._preAcceptedFiles.delete(fileId);
      } else {
        acceptMsg = await new Promise((resolve, reject) => {
          const onAbort = () => {
            this._pendingAcceptResolvers.delete(fileId);
            reject(new DOMException('Transfer aborted', 'AbortError'));
          };
          abortController.signal.addEventListener('abort', onAbort, { once: true });
          this._pendingAcceptResolvers.set(fileId, {
            resolve: (msg) => {
              abortController.signal.removeEventListener('abort', onAbort);
              resolve(msg);
            },
            reject: (err) => {
              abortController.signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          });
        });
      }

      creditWindow.available = acceptMsg.initialCredit || INITIAL_CREDIT;
      entry.status = 'transferring';
      const startedAt = performance.now();
      this._activeOutbound.startedAt = startedAt;
      this.callbacks.onOutboundState?.(fileId, 'transferring');
      this._sendCtrl({ type: 'FILE_START', fileId });

      const hasher = new Sha256();
      let offset = 0;
      let lastTelemetryAt = 0;
      let speedAnchorTime = startedAt;
      let speedAnchorBytes = 0;
      let currentSpeedBps = 0;

      while (offset < file.size) {
        if (abortController.signal.aborted) {
          throw new DOMException('Transfer aborted', 'AbortError');
        }

        const chunkLen = Math.min(CHUNK_SIZE, file.size - offset);

        if (creditWindow.available < chunkLen) {
          await creditWindow.waitForCredit(chunkLen, abortController.signal);
        }

        if (this.dataChannel.bufferedAmount > HIGH_WATER_MARK) {
          await waitForBufferDrain(this.dataChannel, HIGH_WATER_MARK, abortController.signal);
        }

        const buffer = await file.slice(offset, offset + chunkLen).arrayBuffer();
        if (abortController.signal.aborted) {
          throw new DOMException('Transfer aborted', 'AbortError');
        }

        hasher.update(new Uint8Array(buffer));
        this.dataChannel.send(buffer);
        creditWindow.consume(buffer.byteLength);
        offset += buffer.byteLength;

        const now = performance.now();
        if (now - lastTelemetryAt >= 100 || offset === file.size) {
          const dt = (now - speedAnchorTime) / 1000;
          if (dt >= 0.25 || offset === file.size) {
            const deltaBytes = offset - speedAnchorBytes;
            const instSpeed = dt > 0 ? deltaBytes / dt : 0;
            currentSpeedBps = currentSpeedBps > 0
              ? currentSpeedBps * 0.6 + instSpeed * 0.4
              : instSpeed;
            speedAnchorTime = now;
            speedAnchorBytes = offset;
          }
          lastTelemetryAt = now;
          const remaining = file.size - offset;
          const etaSeconds = currentSpeedBps > 0 ? remaining / currentSpeedBps : null;

          this.callbacks.onOutboundProgress?.({
            fileId,
            transferredBytes: offset,
            totalBytes: file.size,
            speedBps: currentSpeedBps,
            etaSeconds,
          });
        }
      }

      const sha256 = hasher.digest();
      entry.status = 'verifying';
      this.callbacks.onOutboundState?.(fileId, 'verifying', { sha256 });
      this._sendCtrl({
        type: 'FILE_EOF',
        fileId,
        totalBytes: file.size,
        sha256,
      });

      const verifyMsg = await new Promise((resolve, reject) => {
        const onAbort = () => {
          this._pendingVerifyResolvers.delete(fileId);
          reject(new DOMException('Transfer aborted', 'AbortError'));
        };
        abortController.signal.addEventListener('abort', onAbort, { once: true });
        this._pendingVerifyResolvers.set(fileId, {
          resolve: (msg) => {
            abortController.signal.removeEventListener('abort', onAbort);
            resolve(msg);
          },
          reject: (err) => {
            abortController.signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        });
      });

      entry.status = verifyMsg.match ? 'verified' : 'mismatch';
      this.callbacks.onOutboundComplete?.({
        fileId,
        match: Boolean(verifyMsg.match),
        senderSha256: sha256,
        receiverSha256: verifyMsg.receiverSha256,
        totalBytes: file.size,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || entry.status === 'cancelled') {
        entry.status = 'cancelled';
        this.callbacks.onOutboundAborted?.(fileId, err?.message || 'Cancelled');
      } else {
        entry.status = 'error';
        this.callbacks.onOutboundAborted?.(fileId, err?.message || 'Transfer error');
      }
    } finally {
      creditWindow.abortAll();
      this._pendingAcceptResolvers.delete(fileId);
      this._pendingVerifyResolvers.delete(fileId);
      this._activeOutbound = null;
      this.callbacks.onTransferActivityChange?.(this.hasActiveTransfer());
    }
  }

  abortOutboundFile(fileId, reason = 'Cancelled by sender', notifyRemote = true) {
    const queued = this._outboundQueue.find((item) => item.fileId === fileId);
    if (queued) {
      queued.status = 'cancelled';
    }

    if (this._activeOutbound && this._activeOutbound.fileId === fileId) {
      this._activeOutbound.abortController.abort(new DOMException(reason, 'AbortError'));
      this._activeOutbound.creditWindow.abortAll(new DOMException(reason, 'AbortError'));
    }

    const acceptWaiter = this._pendingAcceptResolvers.get(fileId);
    if (acceptWaiter) {
      this._pendingAcceptResolvers.delete(fileId);
      acceptWaiter.reject(new DOMException(reason, 'AbortError'));
    }

    const verifyWaiter = this._pendingVerifyResolvers.get(fileId);
    if (verifyWaiter) {
      this._pendingVerifyResolvers.delete(fileId);
      verifyWaiter.reject(new DOMException(reason, 'AbortError'));
    }

    if (notifyRemote) {
      this._sendCtrl({ type: 'FILE_ABORT', fileId, reason });
    }
    this.callbacks.onOutboundAborted?.(fileId, reason);
  }

  /**
   * Receiver accepts an offered file and binds a streaming writer (Tier 1, Tier 2, or Tier 3).
   */
  acceptInboundFile(fileMeta, writer) {
    const hasher = new Sha256();
    const state = {
      fileId: fileMeta.fileId,
      fileMeta,
      writer,
      hasher,
      receivedBytes: 0,
      unackedFlushedBytes: 0,
      eofMessage: null,
      aborted: false,
      finalizing: false,
      startedAt: performance.now(),
      lastTelemetryAt: 0,
      speedAnchorTime: performance.now(),
      speedAnchorBytes: 0,
      currentSpeedBps: 0,
    };

    this._activeInbound = state;
    this.callbacks.onTransferActivityChange?.(true);

    this._sendCtrl({
      type: 'FILE_ACCEPT',
      fileId: fileMeta.fileId,
      initialCredit: INITIAL_CREDIT,
    });

    return state;
  }

  reportInboundFlushedBytes(fileId, bytes) {
    const active = this._activeInbound;
    if (!active || active.fileId !== fileId || active.aborted) return;

    active.unackedFlushedBytes += bytes;
    if (active.unackedFlushedBytes >= FLUSH_ACK_THRESHOLD) {
      const ackBytes = active.unackedFlushedBytes;
      active.unackedFlushedBytes = 0;
      this._sendCtrl({
        type: 'FLUSH_ACK',
        fileId,
        bytes: ackBytes,
      });
    }
  }

  declineInboundFile(fileId, reason = 'Declined by receiver') {
    this._inboundQueue.delete(fileId);
    this._sendCtrl({ type: 'FILE_REJECT', fileId, reason });
    this.callbacks.onInboundAborted?.(fileId, reason);
  }

  async abortInboundFile(fileId, reason = 'Cancelled by receiver', notifyRemote = true) {
    this._inboundQueue.delete(fileId);

    if (this._activeInbound && this._activeInbound.fileId === fileId) {
      const active = this._activeInbound;
      active.aborted = true;
      this._activeInbound = null;
      try {
        await active.writer.abort();
      } catch {
        // Ignore writer cleanup errors
      }
    }

    if (notifyRemote) {
      this._sendCtrl({ type: 'FILE_CANCEL_RX', fileId, reason });
    }
    this.callbacks.onInboundAborted?.(fileId, reason);
    this.callbacks.onTransferActivityChange?.(this.hasActiveTransfer());
  }

  _handleCtrlMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'BATCH_OFFER': {
        const normalizedFiles = (msg.files || []).map((f) => {
          const mimeType = f.type || f.mimeType || 'application/octet-stream';
          const name = inferFilenameWithExtension(f.name, mimeType);
          return { ...f, name, type: mimeType, mimeType };
        });
        for (const f of normalizedFiles) {
          this._inboundQueue.set(f.fileId, { ...f, batchId: msg.batchId });
        }
        this.callbacks.onInboundBatchOffer?.(msg.batchId, normalizedFiles);
        break;
      }

      case 'FILE_ACCEPT': {
        const waiter = this._pendingAcceptResolvers.get(msg.fileId);
        if (waiter) {
          this._pendingAcceptResolvers.delete(msg.fileId);
          waiter.resolve(msg);
        } else {
          this._preAcceptedFiles.set(msg.fileId, msg);
        }
        break;
      }

      case 'FILE_REJECT': {
        const waiter = this._pendingAcceptResolvers.get(msg.fileId);
        if (waiter) {
          this._pendingAcceptResolvers.delete(msg.fileId);
          waiter.reject(new DOMException(msg.reason || 'Declined by receiver', 'AbortError'));
        } else {
          this._preRejectedFiles.set(msg.fileId, msg);
        }
        break;
      }

      case 'FLUSH_ACK': {
        if (this._activeOutbound && this._activeOutbound.fileId === msg.fileId) {
          this._activeOutbound.creditWindow.replenish(msg.bytes);
        }
        break;
      }

      case 'FILE_START': {
        if (this._activeInbound && this._activeInbound.fileId === msg.fileId) {
          this._activeInbound.startedAt = performance.now();
          this._activeInbound.speedAnchorTime = this._activeInbound.startedAt;
          this.callbacks.onInboundState?.(msg.fileId, 'transferring');
          if (this._activeInbound.fileMeta.size === 0 && this._activeInbound.eofMessage) {
            this._finalizeInboundFile();
          }
        }
        break;
      }

      case 'FILE_EOF': {
        if (this._activeInbound && this._activeInbound.fileId === msg.fileId) {
          this._activeInbound.eofMessage = msg;
          if (this._activeInbound.receivedBytes >= msg.totalBytes) {
            this._finalizeInboundFile();
          }
        }
        break;
      }

      case 'FILE_VERIFIED': {
        const waiter = this._pendingVerifyResolvers.get(msg.fileId);
        if (waiter) {
          this._pendingVerifyResolvers.delete(msg.fileId);
          waiter.resolve(msg);
        }
        break;
      }

      case 'FILE_ABORT': {
        this.abortInboundFile(msg.fileId, msg.reason || 'Cancelled by sender', false);
        break;
      }

      case 'FILE_CANCEL_RX': {
        this.abortOutboundFile(msg.fileId, msg.reason || 'Cancelled by receiver', false);
        break;
      }

      default:
        break;
    }
  }

  async _handleDataChunk(rawData) {
    const active = this._activeInbound;
    if (!active || active.aborted) return;

    const buffer = rawData instanceof ArrayBuffer ? rawData : await rawData.arrayBuffer();
    if (active.aborted || this._activeInbound !== active) return;

    // Hash BEFORE transferring ArrayBuffer to Tier 2 Service Worker (which detaches buffer)
    active.hasher.update(new Uint8Array(buffer));
    active.receivedBytes += buffer.byteLength;
    active.writer.write(buffer);

    const total = active.fileMeta.size;
    const now = performance.now();
    if (now - active.lastTelemetryAt >= 100 || active.receivedBytes >= total) {
      const dt = (now - active.speedAnchorTime) / 1000;
      if (dt >= 0.25 || active.receivedBytes >= total) {
        const deltaBytes = active.receivedBytes - active.speedAnchorBytes;
        const instSpeed = dt > 0 ? deltaBytes / dt : 0;
        active.currentSpeedBps = active.currentSpeedBps > 0
          ? active.currentSpeedBps * 0.6 + instSpeed * 0.4
          : instSpeed;
        active.speedAnchorTime = now;
        active.speedAnchorBytes = active.receivedBytes;
      }
      active.lastTelemetryAt = now;
      const remaining = Math.max(0, total - active.receivedBytes);
      const etaSeconds = active.currentSpeedBps > 0 ? remaining / active.currentSpeedBps : null;

      this.callbacks.onInboundProgress?.({
        fileId: active.fileId,
        receivedBytes: active.receivedBytes,
        totalBytes: total,
        speedBps: active.currentSpeedBps,
        etaSeconds,
      });
    }

    if (active.eofMessage && active.receivedBytes >= active.eofMessage.totalBytes) {
      this._finalizeInboundFile();
    }
  }

  async _finalizeInboundFile() {
    const active = this._activeInbound;
    if (!active || active.aborted || active.finalizing) return;
    active.finalizing = true;

    const { fileId, eofMessage, hasher, writer } = active;
    try {
      this.callbacks.onInboundState?.(fileId, 'verifying');
      await writer.finish();
      if (active.aborted) return;

      const receiverSha256 = hasher.digest();
      const match =
        active.receivedBytes === eofMessage.totalBytes &&
        receiverSha256 === eofMessage.sha256;

      this._sendCtrl({
        type: 'FILE_VERIFIED',
        fileId,
        match,
        receiverSha256,
        receivedBytes: active.receivedBytes,
      });

      this._inboundQueue.delete(fileId);
      this._activeInbound = null;

      this.callbacks.onInboundComplete?.({
        fileId,
        match,
        senderSha256: eofMessage.sha256,
        receiverSha256,
        receivedBytes: active.receivedBytes,
        totalBytes: eofMessage.totalBytes,
      });
    } catch (err) {
      await this.abortInboundFile(fileId, err?.message || 'Disk write failed', true);
    } finally {
      this.callbacks.onTransferActivityChange?.(this.hasActiveTransfer());
    }
  }

  hasActiveTransfer() {
    return Boolean(this._activeOutbound || this._activeInbound || this._outboundQueue.length > 0);
  }

  _startStatsPolling() {
    this._stopStatsPolling();
    this._pollDiagnostics();
    this._statsTimer = setInterval(() => {
      this._pollDiagnostics();
    }, 2500);
  }

  _stopStatsPolling() {
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
  }

  async _pollDiagnostics() {
    const diag = await inspectConnectionDiagnostics(this.pc);
    this.callbacks.onDiagnostics?.(diag);
  }

  closePeerConnectionOnly() {
    this._stopStatsPolling();
    if (this._activeOutbound) {
      this.abortOutboundFile(this._activeOutbound.fileId, 'Connection reset', false);
    }
    if (this._activeInbound) {
      this.abortInboundFile(this._activeInbound.fileId, 'Connection reset', false);
    }
    if (this.ctrlChannel) {
      try {
        this.ctrlChannel.close();
      } catch {
        // Ignore
      }
      this.ctrlChannel = null;
    }
    if (this.dataChannel) {
      try {
        this.dataChannel.close();
      } catch {
        // Ignore
      }
      this.dataChannel = null;
    }
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // Ignore
      }
      this.pc = null;
    }
    this._channelsReadyEmitted = false;
  }

  destroy() {
    for (const item of this._outboundQueue) {
      item.status = 'cancelled';
    }
    this._outboundQueue = [];
    this._inboundQueue.clear();
    this._preAcceptedFiles.clear();
    this._preRejectedFiles.clear();
    this.closePeerConnectionOnly();
  }
}
