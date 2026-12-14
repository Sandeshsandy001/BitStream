/**
 * Tactile Web Audio synthesizer + haptics (zero external audio assets).
 * Lazily initializes AudioContext strictly on user interaction to avoid autoplay warnings.
 */
export class TactileAudio {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    try {
      const saved = localStorage.getItem('bitstream_sfx_enabled');
      if (saved === 'false') this.enabled = false;
    } catch {
      // Ignore storage errors
    }
  }

  isEnabled() {
    return this.enabled;
  }

  setEnabled(next) {
    this.enabled = Boolean(next);
    try {
      localStorage.setItem('bitstream_sfx_enabled', String(this.enabled));
    } catch {
      // Ignore storage errors
    }
    if (this.enabled) {
      this._ensureContext();
      this.playKeyTick();
    }
    return this.enabled;
  }

  _ensureContext() {
    if (!this.enabled) return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  _vibrate(pattern) {
    if (!this.enabled) return;
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(pattern);
      } catch {
        // Ignore unsupported vibration errors
      }
    }
  }

  playKeyTick() {
    this._vibrate(10);
    const ctx = this._ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1650, now);
    osc.frequency.exponentialRampToValueAtTime(620, now + 0.018);

    gain.gain.setValueAtTime(0.045, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.022);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.024);
  }

  playLockChime() {
    this._vibrate([10, 28, 14]);
    const ctx = this._ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const notes = [523.25, 783.99]; // C5 -> G5 mechanical lock fifth
    notes.forEach((freq, idx) => {
      const start = now + idx * 0.055;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.055, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.14);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.15);
    });
  }

  playVerifyChord() {
    this._vibrate([12, 24, 18]);
    const ctx = this._ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const freqs = [523.25, 659.25, 783.99]; // C major triad
    freqs.forEach((freq, idx) => {
      const start = now + idx * 0.032;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.04, start + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.3);
    });
  }

  playAbortTick() {
    this._vibrate(15);
    const ctx = this._ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.exponentialRampToValueAtTime(110, now + 0.06);

    gain.gain.setValueAtTime(0.03, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.07);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.075);
  }
}

/**
 * Interactive high-DPI HTML5 Canvas Spatial Transfer Stage.
 * Visualizes device pairing, elastic spring-physics Bezier tether,
 * throughput-scaled data particles, magnetic drag-over, and emerald SHA-256 verification shockwaves.
 */
export class TransferStage {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onNodeTap = options.onNodeTap || null;

    this.state = 'waiting'; // 'waiting' | 'paired' | 'transferring' | 'verified'
    this.direction = 'outbound'; // 'outbound' | 'inbound'
    this.localKind = this._classifyDevice(navigator.userAgent || '');
    this.localLabel = 'THIS DEVICE';
    this.peerKind = 'desktop';
    this.peerLabel = 'PEER DEVICE';
    this.peerSubLabel = 'STANDBY';
    this.localSubLabel = this.localKind === 'mobile' ? 'MOBILE' : 'WORKSTATION';

    this.throughputBps = 0;
    this.width = 640;
    this.height = 176;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.theme = 'dark';
    this.themeColors = this._getPalette('dark');

    // Spring-physics Bezier control offset & ripple
    this.springY = 0;
    this.springVy = 0;
    this.springX = 0;
    this.springVx = 0;
    this.ripple = 0;
    this.ripplePhase = 0;

    // Cursor & magnetic drag state
    this.pointer = { x: 0, y: 0, inside: false };
    this.magnet = { x: 0, y: 0, active: false };
    this.hoveredNode = null; // 'local' | 'peer' | null

    // Particle & shockwave pools
    this.particles = [];
    this.shockwaves = [];
    this.verifyTimer = null;
    this.lastFrameTime = performance.now();
    this.rafId = null;

    this._bindEvents();
    this._observeSize();
    this._startLoop();
  }

  _getPalette(theme) {
    if (theme === 'light') {
      return {
        dot: '#c2c2cf',
        standbyTether: '#c4c4cf',
        lockedTether: '#71717a',
        nodeFillActive: '#ffffff',
        nodeFillIdle: '#f1f1f4',
        nodeStrokeActive: '#b8b8c4',
        nodeStrokeIdle: '#d4d4dc',
        dotIdle: '#a1a1aa',
        iconActive: '#141418',
        iconIdle: '#71717a',
        labelActive: '#141418',
        labelIdle: '#71717a',
        subLabel: '#555562',
        hudBg: '#ffffff',
        hudTextIdle: '#555562',
        hudTextLocked: '#141418',
        hudBorderLocked: '#b8b8c4',
        hudBorderIdle: '#d4d4dc',
        accent: '#ea500e',
        emerald: '#059669',
      };
    }
    return {
      dot: '#363642',
      standbyTether: '#2d2d35',
      lockedTether: '#52525b',
      nodeFillActive: '#151519',
      nodeFillIdle: '#0e0e11',
      nodeStrokeActive: '#383842',
      nodeStrokeIdle: '#242429',
      dotIdle: '#3f3f46',
      iconActive: '#f4f4f6',
      iconIdle: '#52525b',
      labelActive: '#f4f4f6',
      labelIdle: '#71717a',
      subLabel: '#71717a',
      hudBg: '#121215',
      hudTextIdle: '#a1a1aa',
      hudTextLocked: '#e4e4e7',
      hudBorderLocked: '#2e2e36',
      hudBorderIdle: '#27272a',
      accent: '#ff5e1a',
      emerald: '#10b981',
    };
  }

  setTheme(theme) {
    this.theme = theme === 'light' ? 'light' : 'dark';
    this.themeColors = this._getPalette(this.theme);
  }

  _classifyDevice(label) {
    return /iphone|ipad|android|mobile|phone|tablet/i.test(label || '') ? 'mobile' : 'desktop';
  }

  setLocalInfo(deviceName) {
    this.localKind = this._classifyDevice(deviceName || navigator.userAgent || '');
    this.localSubLabel = (deviceName || (this.localKind === 'mobile' ? 'MOBILE' : 'DESKTOP')).toUpperCase();
  }

  setPeerInfo(deviceName, connected = false) {
    if (!deviceName) {
      this.peerKind = 'desktop';
      this.peerSubLabel = 'STANDBY';
      return;
    }
    this.peerKind = this._classifyDevice(deviceName);
    this.peerSubLabel = connected ? deviceName.toUpperCase() : 'RECONNECTING';
  }

  setState(nextState, meta = {}) {
    if (nextState !== 'verified' && this.verifyTimer) {
      clearTimeout(this.verifyTimer);
      this.verifyTimer = null;
    }

    const prevState = this.state;
    this.state = nextState;

    if (meta.direction) {
      this.direction = meta.direction;
    }
    if (typeof meta.throughputBps === 'number') {
      this.throughputBps = Math.max(0, meta.throughputBps);
    } else if (nextState !== 'transferring') {
      this.throughputBps = 0;
    }

    if (prevState === 'waiting' && nextState === 'paired') {
      this.triggerRipple(18);
    }
  }

  updateThroughput(bps, direction = 'outbound') {
    this.state = 'transferring';
    this.direction = direction;
    this.throughputBps = Math.max(0, bps || 0);
  }

  triggerVerifiedPulse(direction = 'inbound') {
    // Pulse travels from receiver back to sender when SHA-256 matches
    const pulseFrom = direction === 'outbound' ? 'peer' : 'local';
    this.state = 'verified';
    this.shockwaves.push({
      progress: 0,
      from: pulseFrom,
      ringRadius: 16,
      alpha: 1,
    });
    this.triggerRipple(-14);

    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.verifyTimer = setTimeout(() => {
      this.verifyTimer = null;
      if (this.state === 'verified') {
        this.state = 'paired';
      }
    }, 1600);
  }

  triggerRipple(impulse = 16) {
    this.springVy += impulse * 18;
    this.ripple = 1;
    this.ripplePhase = 0;
  }

  setMagnetCursor(clientX, clientY, active) {
    if (!active) {
      this.magnet.active = false;
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    this.magnet.x = clientX - rect.left;
    this.magnet.y = clientY - rect.top;
    this.magnet.active = true;
  }

  _bindEvents() {
    this._onPointerMove = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      this.pointer = { x, y, inside: true };

      const hit = this._hitTestNode(x, y);
      if (hit !== this.hoveredNode) {
        this.hoveredNode = hit;
        this.canvas.style.cursor = hit ? 'pointer' : 'default';
        if (hit && this.state !== 'waiting') {
          this.triggerRipple(hit === 'local' ? 10 : -10);
        }
      }
    };

    this._onPointerLeave = () => {
      this.pointer.inside = false;
      this.hoveredNode = null;
      this.canvas.style.cursor = 'default';
    };

    this._onPointerDown = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hit = this._hitTestNode(x, y);
      this.triggerRipple(hit === 'peer' ? -20 : 20);
      if (hit) {
        this.onNodeTap?.(hit);
      }
    };

    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerleave', this._onPointerLeave);
    this.canvas.addEventListener('pointerdown', this._onPointerDown);
  }

  _observeSize() {
    const updateSize = () => {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      this.width = rect.width;
      this.height = rect.height;
      this.canvas.width = Math.round(rect.width * this.dpr);
      this.canvas.height = Math.round(rect.height * this.dpr);
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    };

    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(updateSize);
      this._ro.observe(this.canvas);
    } else {
      window.addEventListener('resize', updateSize);
      this._resizeFallback = updateSize;
    }
  }

  _getNodeAnchors() {
    const pad = Math.max(58, Math.min(115, this.width * 0.16));
    const cy = this.height * 0.52;
    return {
      local: { x: pad, y: cy },
      peer: { x: this.width - pad, y: cy },
    };
  }

  _hitTestNode(x, y) {
    const { local, peer } = this._getNodeAnchors();
    if (Math.hypot(x - local.x, y - local.y) <= 32) return 'local';
    if (Math.hypot(x - peer.x, y - peer.y) <= 32) return 'peer';
    return null;
  }

  _startLoop() {
    const tick = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTime) / 1000));
      this.lastFrameTime = now;
      this._stepPhysics(dt, now);
      this._render(now);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _stepPhysics(dt, now) {
    const { local, peer } = this._getNodeAnchors();
    const midX = (local.x + peer.x) * 0.5;
    const midY = (local.y + peer.y) * 0.5;

    let targetDx = 0;
    let targetDy = Math.sin(now * 0.0018) * 3;

    if (this.magnet.active) {
      targetDx = Math.max(-70, Math.min(70, (this.magnet.x - midX) * 0.48));
      targetDy = Math.max(-52, Math.min(52, (this.magnet.y - midY) * 0.65));
    } else if (this.pointer.inside && this.state !== 'waiting') {
      const dist = Math.hypot(this.pointer.x - midX, this.pointer.y - midY);
      if (dist < 150) {
        const pull = 1 - dist / 150;
        targetDx = (this.pointer.x - midX) * 0.16 * pull;
        targetDy = (this.pointer.y - midY) * 0.25 * pull;
      }
    }

    const stiffness = 135;
    const damping = 11.5;
    this.springVx += ((targetDx - this.springX) * stiffness - this.springVx * damping) * dt;
    this.springVy += ((targetDy - this.springY) * stiffness - this.springVy * damping) * dt;
    this.springX += this.springVx * dt;
    this.springY += this.springVy * dt;

    if (this.ripple > 0.005) {
      this.ripple *= Math.exp(-3.5 * dt);
      this.ripplePhase += dt * 16;
    } else {
      this.ripple = 0;
    }

    // Spawn & advance data particles while transferring
    if (this.state === 'transferring') {
      const mbps = this.throughputBps / (1024 * 1024);
      const speedNorm = Math.min(1, Math.max(0.18, mbps / 60));
      const desiredCount = Math.round(14 + speedNorm * 26);

      while (this.particles.length < desiredCount) {
        this.particles.push({
          t: Math.random(),
          speed: 0.45 + speedNorm * 1.15 + Math.random() * 0.25,
          size: 1.8 + Math.random() * 1.8,
          alpha: 0.55 + Math.random() * 0.45,
        });
      }

      for (const p of this.particles) {
        p.t += p.speed * dt;
        if (p.t > 1) p.t -= 1;
      }
    } else if (this.particles.length > 0) {
      this.particles.length = 0;
    }

    // Advance emerald verification shockwaves
    for (let i = this.shockwaves.length - 1; i >= 0; i -= 1) {
      const sw = this.shockwaves[i];
      sw.progress += dt * 1.45;
      sw.ringRadius += dt * 78;
      sw.alpha = Math.max(0, 1 - sw.progress);
      if (sw.progress >= 1) {
        this.shockwaves.splice(i, 1);
      }
    }
  }

  _evalQuadBezier(p0, cp, p1, t) {
    const inv = 1 - t;
    return {
      x: inv * inv * p0.x + 2 * inv * t * cp.x + t * t * p1.x,
      y: inv * inv * p0.y + 2 * inv * t * cp.y + t * t * p1.y,
    };
  }

  _render(now) {
    const ctx = this.ctx;
    const palette = this.themeColors;
    const w = this.width;
    const h = this.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle precision dot-matrix canvas backdrop
    ctx.fillStyle = palette.dot;
    const step = 20;
    for (let gx = 10; gx < w; gx += step) {
      for (let gy = 10; gy < h; gy += step) {
        ctx.fillRect(gx, gy, 1.5, 1.5);
      }
    }

    const { local, peer } = this._getNodeAnchors();
    const cp = {
      x: (local.x + peer.x) * 0.5 + this.springX,
      y: (local.y + peer.y) * 0.5 + this.springY,
    };

    if (this.state === 'waiting') {
      this._drawSonarRings(ctx, local.x, local.y, now);
      this._drawDashedStandbyTether(ctx, local, peer, cp);
    } else {
      this._drawActiveTether(ctx, local, peer, cp);
    }

    if (this.state === 'transferring') {
      this._drawParticles(ctx, local, peer, cp);
    }

    for (const sw of this.shockwaves) {
      this._drawShockwave(ctx, local, peer, cp, sw);
    }

    this._drawDeviceNode(ctx, local.x, local.y, {
      kind: this.localKind,
      title: this.localLabel,
      sub: this.localSubLabel,
      active: true,
      hovered: this.hoveredNode === 'local',
      accent: this.state === 'verified' ? palette.emerald : palette.accent,
    });

    this._drawDeviceNode(ctx, peer.x, peer.y, {
      kind: this.peerKind,
      title: this.peerLabel,
      sub: this.peerSubLabel,
      active: this.state !== 'waiting',
      hovered: this.hoveredNode === 'peer',
      accent: this.state === 'verified' ? palette.emerald : palette.accent,
    });

    this._drawCenterHud(ctx, (local.x + peer.x) * 0.5, 22);
  }

  _drawSonarRings(ctx, x, y, now) {
    for (let i = 0; i < 3; i += 1) {
      const phase = ((now * 0.00055 + i / 3) % 1);
      const radius = 26 + phase * 62;
      const alpha = (1 - phase) * 0.42;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255, 94, 26, ${alpha.toFixed(3)})`;
      ctx.lineWidth = 1.25;
      ctx.stroke();
    }
  }

  _drawDashedStandbyTether(ctx, p0, p1, cp) {
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([4, 6]);
    ctx.moveTo(p0.x + 26, p0.y);
    ctx.quadraticCurveTo(cp.x, cp.y, p1.x - 26, p1.y);
    ctx.strokeStyle = this.themeColors.standbyTether;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
  }

  _drawActiveTether(ctx, p0, p1, cp) {
    const palette = this.themeColors;
    const start = { x: p0.x + 26, y: p0.y };
    const end = { x: p1.x - 26, y: p1.y };
    const isTx = this.state === 'transferring';
    const isVerified = this.state === 'verified';

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);

    if (this.ripple > 0.02) {
      const segments = 24;
      for (let i = 1; i <= segments; i += 1) {
        const t = i / segments;
        const pt = this._evalQuadBezier(start, cp, end, t);
        const env = Math.sin(t * Math.PI);
        const wave = Math.sin(t * Math.PI * 3 - this.ripplePhase) * this.ripple * 7 * env;
        ctx.lineTo(pt.x, pt.y + wave);
      }
    } else {
      ctx.quadraticCurveTo(cp.x, cp.y, end.x, end.y);
    }

    if (isVerified) {
      ctx.strokeStyle = palette.emerald;
      ctx.lineWidth = 2.5;
      ctx.shadowColor = 'rgba(16, 185, 129, 0.45)';
      ctx.shadowBlur = 10;
    } else if (isTx) {
      const mbps = this.throughputBps / (1024 * 1024);
      const glow = 6 + Math.min(14, mbps * 0.25);
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 2.25;
      ctx.shadowColor = 'rgba(255, 94, 26, 0.45)';
      ctx.shadowBlur = glow;
    } else {
      ctx.strokeStyle = this.magnet.active ? palette.accent : palette.lockedTether;
      ctx.lineWidth = this.magnet.active ? 2 : 1.75;
    }

    ctx.stroke();
    ctx.restore();
  }

  _drawParticles(ctx, p0, p1, cp) {
    const start = { x: p0.x + 26, y: p0.y };
    const end = { x: p1.x - 26, y: p1.y };

    ctx.save();
    for (const p of this.particles) {
      const t = this.direction === 'inbound' ? 1 - p.t : p.t;
      const pt = this._evalQuadBezier(start, cp, end, t);

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, p.size, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255, 138, 76, ${p.alpha.toFixed(2)})`;
      ctx.shadowColor = 'rgba(255, 94, 26, 0.75)';
      ctx.shadowBlur = 8;
      ctx.fill();
    }
    ctx.restore();
  }

  _drawShockwave(ctx, p0, p1, cp, sw) {
    const start = { x: p0.x + 26, y: p0.y };
    const end = { x: p1.x - 26, y: p1.y };
    const originNode = sw.from === 'peer' ? p1 : p0;
    const t = sw.from === 'peer' ? 1 - sw.progress : sw.progress;
    const pt = this._evalQuadBezier(start, cp, end, Math.max(0, Math.min(1, t)));

    ctx.save();
    // Expanding ring at verifying receiver node
    ctx.beginPath();
    ctx.arc(originNode.x, originNode.y, sw.ringRadius, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(16, 185, 129, ${(sw.alpha * 0.65).toFixed(3)})`;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Traveling emerald verification packet back to sender
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(16, 185, 129, ${sw.alpha.toFixed(3)})`;
    ctx.shadowColor = 'rgba(16, 185, 129, 0.85)';
    ctx.shadowBlur = 12;
    ctx.fill();
    ctx.restore();
  }

  _drawDeviceNode(ctx, x, y, opts) {
    const { kind, title, sub, active, hovered, accent } = opts;
    const palette = this.themeColors;
    ctx.save();

    // Outer tactile ring
    ctx.beginPath();
    ctx.arc(x, y, 25, 0, Math.PI * 2);
    ctx.fillStyle = active ? palette.nodeFillActive : palette.nodeFillIdle;
    ctx.fill();
    ctx.lineWidth = hovered ? 2 : 1.25;
    ctx.strokeStyle = active ? (hovered ? accent : palette.nodeStrokeActive) : palette.nodeStrokeIdle;
    if (!active) ctx.setLineDash([3, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Active status dot
    ctx.beginPath();
    ctx.arc(x + 17, y - 17, 4, 0, Math.PI * 2);
    ctx.fillStyle = active ? accent : palette.dotIdle;
    ctx.fill();

    // Crisp vector icon (Laptop vs Phone)
    ctx.strokeStyle = active ? palette.iconActive : palette.iconIdle;
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (kind === 'mobile') {
      ctx.strokeRect(x - 7, y - 11, 14, 22);
      ctx.beginPath();
      ctx.moveTo(x - 2, y + 7);
      ctx.lineTo(x + 2, y + 7);
      ctx.stroke();
    } else {
      ctx.strokeRect(x - 11, y - 9, 22, 14);
      ctx.beginPath();
      ctx.moveTo(x - 14, y + 8);
      ctx.lineTo(x + 14, y + 8);
      ctx.stroke();
    }

    // Labels beneath node
    ctx.textAlign = 'center';
    ctx.fillStyle = active ? palette.labelActive : palette.labelIdle;
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(title, x, y + 41);

    ctx.fillStyle = palette.subLabel;
    ctx.font = '500 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(sub.slice(0, 18), x, y + 54);
    ctx.restore();
  }

  _drawCenterHud(ctx, cx, y) {
    const palette = this.themeColors;
    let text = 'SONAR // AWAITING PEER';
    let color = palette.hudTextIdle;
    let border = palette.hudBorderIdle;

    if (this.state === 'verified') {
      text = 'SHA-256 VERIFIED MATCH';
      color = palette.emerald;
      border = 'rgba(16, 185, 129, 0.45)';
    } else if (this.state === 'transferring') {
      const mbps = (this.throughputBps / (1024 * 1024)).toFixed(1);
      const arrow = this.direction === 'inbound' ? '◂ RX' : 'TX ▸';
      text = `${arrow} ${mbps} MB/s`;
      color = palette.accent;
      border = 'rgba(255, 94, 26, 0.45)';
    } else if (this.state === 'paired') {
      text = this.magnet.active ? 'DROP TO QUEUE' : 'TETHER LOCKED';
      color = this.magnet.active ? palette.accent : palette.hudTextLocked;
      border = this.magnet.active ? 'rgba(255, 94, 26, 0.5)' : palette.hudBorderLocked;
    }

    ctx.save();
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    const textW = ctx.measureText(text).width;
    const pillW = textW + 20;
    const pillH = 22;

    const pillX = cx - pillW * 0.5;
    const pillY = y - pillH * 0.5;
    const r = Math.min(pillH * 0.5, 11);

    ctx.fillStyle = palette.hudBg;
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pillX + r, pillY);
    ctx.lineTo(pillX + pillW - r, pillY);
    ctx.quadraticCurveTo(pillX + pillW, pillY, pillX + pillW, pillY + r);
    ctx.lineTo(pillX + pillW, pillY + pillH - r);
    ctx.quadraticCurveTo(pillX + pillW, pillY + pillH, pillX + pillW - r, pillY + pillH);
    ctx.lineTo(pillX + r, pillY + pillH);
    ctx.quadraticCurveTo(pillX, pillY + pillH, pillX, pillY + pillH - r);
    ctx.lineTo(pillX, pillY + r);
    ctx.quadraticCurveTo(pillX, pillY, pillX + r, pillY);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, y + 0.5);
    ctx.restore();
  }

  destroy() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    if (this._ro) this._ro.disconnect();
    if (this._resizeFallback) window.removeEventListener('resize', this._resizeFallback);
    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerleave', this._onPointerLeave);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
  }
}
