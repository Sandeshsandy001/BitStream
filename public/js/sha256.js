// FIPS 180-4 SHA-256 round constants
const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Zero-allocation streaming SHA-256 hasher safe for 20 GB+ files.
 * Reuses a single Int32Array(64) message schedule and 8-word state register,
 * tracking processed bytes with BigInt so 64-bit bit-length padding never overflows.
 */
export class Sha256 {
  constructor() {
    this.state = new Uint32Array(8);
    this.w = new Int32Array(64);
    this.block = new Uint8Array(64);
    this.blockView = new DataView(this.block.buffer);
    this.reset();
  }

  reset() {
    this.state[0] = 0x6a09e667;
    this.state[1] = 0xbb67ae85;
    this.state[2] = 0x3c6ef372;
    this.state[3] = 0xa54ff53a;
    this.state[4] = 0x510e527f;
    this.state[5] = 0x9b05688c;
    this.state[6] = 0x1f83d9ab;
    this.state[7] = 0x5be0cd19;
    this.block.fill(0);
    this.blockLen = 0;
    this.totalBytes = 0n;
    this._cachedDigest = null;
    return this;
  }

  /**
   * Encode 64-bit big-endian bit length (totalBytes * 8n) into a DataView.
   */
  static writeBitLength64(view, byteOffset, totalBytes) {
    const bitLength = BigInt(totalBytes) * 8n;
    const high = Number((bitLength >> 32n) & 0xffffffffn);
    const low = Number(bitLength & 0xffffffffn);
    view.setUint32(byteOffset, high, false);
    view.setUint32(byteOffset + 4, low, false);
  }

  /**
   * Feed a Uint8Array (or ArrayBuffer) chunk incrementally without allocations.
   */
  update(input) {
    if (this._cachedDigest !== null) {
      throw new Error('Cannot update Sha256 after digest() has been finalized');
    }
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const len = bytes.byteLength;
    if (len === 0) return this;

    this.totalBytes += BigInt(len);
    let pos = 0;

    if (this.blockLen > 0) {
      const needed = 64 - this.blockLen;
      if (len < needed) {
        this.block.set(bytes, this.blockLen);
        this.blockLen += len;
        return this;
      }
      this.block.set(bytes.subarray(0, needed), this.blockLen);
      this._compress(this.block, 0);
      this.blockLen = 0;
      pos = needed;
    }

    while (pos + 64 <= len) {
      this._compress(bytes, pos);
      pos += 64;
    }

    if (pos < len) {
      const rem = len - pos;
      this.block.set(bytes.subarray(pos), 0);
      this.blockLen = rem;
    }

    return this;
  }

  _compress(bytes, offset) {
    const w = this.w;
    const state = this.state;

    for (let i = 0; i < 16; i += 1) {
      const p = offset + (i << 2);
      w[i] =
        (bytes[p] << 24) |
        (bytes[p + 1] << 16) |
        (bytes[p + 2] << 8) |
        bytes[p + 3];
    }

    for (let i = 16; i < 64; i += 1) {
      const v15 = w[i - 15];
      const s0 = ((v15 >>> 7) | (v15 << 25)) ^ ((v15 >>> 18) | (v15 << 14)) ^ (v15 >>> 3);
      const v2 = w[i - 2];
      const s1 = ((v2 >>> 17) | (v2 << 15)) ^ ((v2 >>> 19) | (v2 << 13)) ^ (v2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = state[0] | 0;
    let b = state[1] | 0;
    let c = state[2] | 0;
    let d = state[3] | 0;
    let e = state[4] | 0;
    let f = state[5] | 0;
    let g = state[6] | 0;
    let h = state[7] | 0;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }

  /**
   * Finalize SHA-256 and return 64-char lowercase hexadecimal digest.
   */
  digest() {
    if (this._cachedDigest !== null) return this._cachedDigest;

    this.block[this.blockLen++] = 0x80;

    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this._compress(this.block, 0);
      this.blockLen = 0;
    }

    this.block.fill(0, this.blockLen, 56);
    Sha256.writeBitLength64(this.blockView, 56, this.totalBytes);
    this._compress(this.block, 0);

    let hex = '';
    for (let i = 0; i < 8; i += 1) {
      hex += this.state[i].toString(16).padStart(8, '0');
    }
    this._cachedDigest = hex;
    return hex;
  }
}
