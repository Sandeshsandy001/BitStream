# BitStream

BitStream — Zero-compression, peer-to-peer WebRTC file transfer directly between your devices with streaming 64-bit SHA-256 verification and flat RAM usage on 20 GB+ files.

## Features

- **Zero Quality Loss & Flat Memory (< 50 MB RAM):** Lazily slices files in 16 KB (`16384` B) chunks over ordered `RTCDataChannel`s (`file-ctrl` + `file-data`) with `1 MB` SCTP `bufferedAmount` backpressure and a `16 MB` / `4 MB` storage-gated `FLUSH_ACK` credit window.
- **Two-Tier Zero-RAM Receiver Disk Streaming:**
  - **Tier 1 (Desktop Chromium):** Direct disk streaming via `showSaveFilePicker` / `showDirectoryPicker` + sequential `FileSystemWritableFileStream` queue with extension/MIME preservation.
  - **Tier 2 (Mobile & Non-Chromium):** Service Worker (`/sw.js`) `ReadableStream` via `MessageChannel` (`ByteLengthQueuingStrategy` at `4 MB` high-water mark) streaming directly to the browser's native download manager.
  - **Tier 3 Fallback:** Guarded in-memory `Blob` fallback only when Service Workers are unavailable (e.g., insecure HTTP LAN access).
- **64-Bit Streaming SHA-256 Verification:** Zero-allocation pure-JS incremental `Sha256` with `BigInt` 64-bit bit-length tracking so multi-gigabyte transfers verify bit-for-bit without buffering the file.
- **Dual 6-Digit PIN & QR Pairing:** Random 6-digit PIN (`?pin=`), optional custom room code/passcode (`?room=`), automatic reconnection via 32-byte `sessionToken`, rate limiting, and prioritized LAN IP QR resolution.
- **Tactile Spatial UI:** High-DPI HTML5 Canvas spatial link stage (`TransferStage`), mechanical PIN keycaps, 3D PIN/QR flip card, Light/Dark theme toggle, and synthesized Web Audio API feedback (`TactileAudio`).

## Quick Start

```bash
npm install
cp .env.example .env
npm start
```

Run automated tests:

```bash
npm test
```

## Deploying with HTTPS (`wss://`)

HTTPS is required on non-`localhost` hosts (including phones) for Service Worker Tier 2 streaming, File System Access, and Screen Wake Lock.

- **Caddy:** `reverse_proxy localhost:3000`
- **Nginx:** Proxy `/` with `Upgrade` / `Connection "upgrade"` headers and `TRUST_PROXY=true`.
- **Render:** Build `npm install`, Start `npm start`, set `TRUST_PROXY=true` and optional `TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL`.
