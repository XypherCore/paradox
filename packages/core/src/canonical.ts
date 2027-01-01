import { ParadoxError } from "./errors.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Validates that an untrusted value is pure finite JSON within max nesting depth and contains no prototype-pollution keys.
 */
export function assertSafeJsonStructure(
  value: unknown,
  maxDepth = 32,
  seen: Set<object> = new Set(),
  depth = 0
): void {
  if (depth > maxDepth) {
    throw new ParadoxError(
      "INVALID_STATE",
      `Snapshot structure exceeded max nesting depth (${String(maxDepth)})`
    );
  }
  if (value === null || value === undefined) {
    return;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ParadoxError("INVALID_STATE", `Non-finite numeric value in snapshot: ${String(value)}`);
    }
    return;
  }
  if (typeof value !== "object") {
    throw new ParadoxError("INVALID_STATE", `Unsupported non-JSON type "${typeof value}" in snapshot`);
  }

  if (seen.has(value)) {
    throw new ParadoxError("INVALID_STATE", "Circular reference detected in snapshot structure");
  }
  seen.add(value);

  if (Array.isArray(value)) {
    const items = value as readonly unknown[];
    for (let i = 0; i < items.length; i++) {
      assertSafeJsonStructure(items[i], maxDepth, seen, depth + 1);
    }
  } else {
    const rec = value as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new ParadoxError("INVALID_STATE", `Forbidden prototype key "${key}" in snapshot`);
      }
      assertSafeJsonStructure(rec[key], maxDepth, seen, depth + 1);
    }
  }

  seen.delete(value);
}

function cloneValidatedJson<T>(
  value: T,
  maxDepth: number,
  seen: Set<object>,
  depth: number
): T {
  if (depth > maxDepth) {
    throw new ParadoxError(
      "INVALID_STATE",
      `Snapshot structure exceeded max nesting depth (${String(maxDepth)})`
    );
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ParadoxError("INVALID_STATE", `Non-finite numeric value in snapshot: ${String(value)}`);
    }
    return value;
  }
  if (typeof value !== "object") {
    throw new ParadoxError("INVALID_STATE", `Unsupported non-JSON type "${typeof value}" in snapshot`);
  }

  if (seen.has(value)) {
    throw new ParadoxError("INVALID_STATE", "Circular reference detected in snapshot structure");
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const items = value as readonly unknown[];
      const outArr = new Array<unknown>(items.length);
      for (let i = 0; i < items.length; i += 1) {
        outArr[i] = cloneValidatedJson(items[i], maxDepth, seen, depth + 1);
      }
      return outArr as unknown as T;
    }
    const src = value as Record<string, unknown>;
    const proto = Object.getPrototypeOf(src) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      throw new ParadoxError("INVALID_STATE", "Unsupported non-plain object in snapshot");
    }
    const out: Record<string, unknown> = {};
    const keys = Object.keys(src);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (FORBIDDEN_KEYS.has(key)) {
        throw new ParadoxError("INVALID_STATE", `Forbidden prototype key "${key}" in snapshot`);
      }
      let v: unknown;
      try {
        v = src[key];
      } catch (err) {
        throw new ParadoxError(
          "INVALID_STATE",
          `Accessor property "${key}" threw during snapshot cloning: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (v !== undefined) {
        out[key] = cloneValidatedJson(v, maxDepth, seen, depth + 1);
      }
    }
    return out as T;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produces a deep, non-aliased structural copy of JSON-compatible values in a single pass
 * while rejecting prototype keys, non-finite numbers, unsupported types, depth overflows, and cycles.
 */
export function deepCloneJson<T>(value: T, maxDepth = 32): T {
  return cloneValidatedJson(value, maxDepth, new Set<object>(), 0);
}

/**
 * Serializes any JSON-compatible value deterministically by sorting object keys lexicographically.
 * Enforces max nesting depth and cycle detection so malformed inputs fail with ParadoxError rather than RangeError.
 */
export function canonicalStringify(
  value: unknown,
  maxDepth = 32,
  seen: Set<object> = new Set(),
  depth = 0
): string {
  if (depth > maxDepth) {
    throw new ParadoxError(
      "INVALID_STATE",
      `Canonical serialization exceeded max nesting depth (${String(maxDepth)})`
    );
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    throw new ParadoxError("INVALID_STATE", "Circular reference detected during canonical serialization");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = new Array<string>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item: unknown = value[i];
        parts[i] = item === undefined ? "null" : canonicalStringify(item, maxDepth, seen, depth + 1);
      }
      return `[${parts.join(",")}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const v = obj[key];
      if (v !== undefined) {
        entries.push(`${JSON.stringify(key)}:${canonicalStringify(v, maxDepth, seen, depth + 1)}`);
      }
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function compressSha256Block(
  state: Uint32Array,
  w: Uint32Array,
  view: DataView,
  offsetBytes: number
): void {
  for (let i = 0; i < 16; i++) {
    w[i] = view.getUint32(offsetBytes + i * 4, false);
  }
  for (let i = 16; i < 64; i++) {
    const w15 = w[i - 15]!;
    const w2 = w[i - 2]!;
    const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
  }

  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;
  let f = state[5]!;
  let g = state[6]!;
  let h = state[7]!;

  for (let i = 0; i < 64; i++) {
    const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
    const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0]! + a) >>> 0;
  state[1] = (state[1]! + b) >>> 0;
  state[2] = (state[2]! + c) >>> 0;
  state[3] = (state[3]! + d) >>> 0;
  state[4] = (state[4]! + e) >>> 0;
  state[5] = (state[5]! + f) >>> 0;
  state[6] = (state[6]! + g) >>> 0;
  state[7] = (state[7]! + h) >>> 0;
}

/**
 * Streaming, zero-dependency FIPS 180-4 SHA-256 incremental hasher for cooperative sliced execution.
 */
export class IncrementalSha256 {
  private readonly state = new Uint32Array(SHA256_INIT);
  private readonly block = new Uint8Array(64);
  private readonly blockView = new DataView(this.block.buffer);
  private readonly w = new Uint32Array(64);
  private blockOffset = 0;
  private totalBytes = 0;
  private pendingHighSurrogate: number | null = null;

  public clone(): IncrementalSha256 {
    const copy = new IncrementalSha256();
    copy.state.set(this.state);
    copy.block.set(this.block);
    copy.blockOffset = this.blockOffset;
    copy.totalBytes = this.totalBytes;
    copy.pendingHighSurrogate = this.pendingHighSurrogate;
    return copy;
  }

  private pushByte(byte: number): void {
    this.block[this.blockOffset++] = byte & 0xff;
    this.totalBytes += 1;
    if (this.blockOffset === 64) {
      compressSha256Block(this.state, this.w, this.blockView, 0);
      this.blockOffset = 0;
    }
  }

  private emitCodePointUtf8(cp: number): void {
    if (cp < 0x80) {
      this.pushByte(cp);
    } else if (cp < 0x800) {
      this.pushByte(0xc0 | (cp >> 6));
      this.pushByte(0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      this.pushByte(0xe0 | (cp >> 12));
      this.pushByte(0x80 | ((cp >> 6) & 0x3f));
      this.pushByte(0x80 | (cp & 0x3f));
    } else {
      this.pushByte(0xf0 | (cp >> 18));
      this.pushByte(0x80 | ((cp >> 12) & 0x3f));
      this.pushByte(0x80 | ((cp >> 6) & 0x3f));
      this.pushByte(0x80 | (cp & 0x3f));
    }
  }

  private flushPendingSurrogate(): void {
    if (this.pendingHighSurrogate !== null) {
      this.pendingHighSurrogate = null;
      // Standard RFC 3629 / WHATWG UTF-8 encodes unpaired UTF-16 surrogates as U+FFFD (EF BF BD).
      this.emitCodePointUtf8(0xfffd);
    }
  }

  public updateBytes(bytes: Uint8Array): this {
    if (bytes.length === 0) {
      return this;
    }
    this.flushPendingSurrogate();
    let pos = 0;
    this.totalBytes += bytes.length;
    if (this.blockOffset > 0 && this.blockOffset + bytes.length >= 64) {
      const fill = 64 - this.blockOffset;
      this.block.set(bytes.subarray(0, fill), this.blockOffset);
      compressSha256Block(this.state, this.w, this.blockView, 0);
      this.blockOffset = 0;
      pos = fill;
    }
    if (bytes.length - pos >= 64) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      while (pos + 64 <= bytes.length) {
        compressSha256Block(this.state, this.w, view, pos);
        pos += 64;
      }
    }
    if (pos < bytes.length) {
      this.block.set(bytes.subarray(pos), this.blockOffset);
      this.blockOffset += bytes.length - pos;
    }
    return this;
  }

  public updateUtf8(input: string): this {
    let i = 0;
    if (this.pendingHighSurrogate !== null && input.length > 0) {
      const first = input.charCodeAt(0);
      const high = this.pendingHighSurrogate;
      this.pendingHighSurrogate = null;
      if (first >= 0xdc00 && first <= 0xdfff) {
        const cp = 0x10000 + ((high - 0xd800) << 10) + (first - 0xdc00);
        this.emitCodePointUtf8(cp);
        i = 1;
      } else {
        this.emitCodePointUtf8(0xfffd);
      }
    }

    for (; i < input.length; i++) {
      const code = input.charCodeAt(i);
      if (code < 0x80) {
        this.pushByte(code);
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < input.length) {
          const low = input.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            const cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
            this.emitCodePointUtf8(cp);
            i += 1;
            continue;
          }
          this.emitCodePointUtf8(0xfffd);
          continue;
        }
        // Hold trailing high surrogate so chunked surrogate pairs match unchunked UTF-8 bytes identically.
        this.pendingHighSurrogate = code;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        this.emitCodePointUtf8(0xfffd);
        continue;
      }
      this.emitCodePointUtf8(code);
    }
    return this;
  }

  /**
   * Computes the FIPS 180-4 SHA-256 hex digest non-destructively without mutating running state.
   */
  public digestHex(): string {
    const fin = this.clone();
    fin.flushPendingSurrogate();

    const finalBytesLen = fin.totalBytes;
    fin.block[fin.blockOffset++] = 0x80;
    if (fin.blockOffset > 56) {
      fin.block.fill(0, fin.blockOffset, 64);
      compressSha256Block(fin.state, fin.w, fin.blockView, 0);
      fin.blockOffset = 0;
    }
    fin.block.fill(0, fin.blockOffset, 56);

    const highBits = Math.floor(finalBytesLen / 0x20000000);
    const lowBits = ((finalBytesLen & 0x1fffffff) << 3) >>> 0;
    fin.blockView.setUint32(56, highBits, false);
    fin.blockView.setUint32(60, lowBits, false);
    compressSha256Block(fin.state, fin.w, fin.blockView, 0);

    let out = "";
    for (let i = 0; i < 8; i++) {
      out += fin.state[i]!.toString(16).padStart(8, "0");
    }
    return out;
  }
}

/**
 * Synchronous, dependency-free FIPS 180-4 SHA-256 hex digest over UTF-8 strings.
 */
export function sha256Hex(input: string): string {
  return new IncrementalSha256().updateUtf8(input).digestHex();
}
