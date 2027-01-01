// Content-defined chunking (SPEC §4) — BuzHash-style rolling gear hash.
// Boundaries depend on content, not position → identical regions of two file
// versions produce identical chunk hashes → dedupe + delta resync (M9).

// Target ~256 KiB chunks (SCTP max message size in browsers is ~256 KiB,
// so ledger chunk == wire chunk in M2). Gear table is deterministic so
// both sides agree; only the sender chunks in practice.
const TARGET = 256 * 1024;
const MIN = 64 * 1024;
const MAX = 512 * 1024;
const WINDOW = 48;
// boundary probability per byte = 2^-18 → expected chunk ≈ 256 KiB
const MASK = (1 << 18) - 1;

const GEAR: Uint32Array = (() => {
  const t = new Uint32Array(256);
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    t[i] = x >>> 0;
  }
  return t;
})();

export interface ChunkBoundary {
  id: number;
  offset: number; // byte offset in file
  size: number;
}

// Scan a Uint8Array region and return content-defined boundaries.
export function findBoundaries(bytes: Uint8Array): ChunkBoundary[] {
  const out: ChunkBoundary[] = [];
  let start = 0;
  let hash = 0;
  for (let i = 0; i < bytes.length; i++) {
    const inPos = i - WINDOW;
    if (inPos >= 0) hash ^= GEAR[bytes[inPos]]; // remove leaving byte (xor gear)
    hash = (hash ^ GEAR[bytes[i]]) >>> 0;
    const pos = i + 1;
    if (pos - start >= MIN && ((hash & MASK) === 0 || pos - start >= MAX)) {
      out.push({ id: out.length, offset: start, size: pos - start });
      start = pos;
    }
  }
  if (start < bytes.length) out.push({ id: out.length, offset: start, size: bytes.length - start });
  return out;
}

// Chunk a File (streaming, bounded memory): reads MAX-size windows and cuts
// content-defined boundaries, carrying the tail (< MIN bytes) into the next
// window so seams never create artificially small chunks.
export async function chunkFile(file: File, onProgress?: (bytes: number) => void): Promise<ChunkBoundary[]> {
  const boundaries: ChunkBoundary[] = [];
  let carry: Uint8Array = new Uint8Array(0);
  let carryOffset = 0; // file offset of carry[0]
  let id = 0;

  for (let windowStart = 0; windowStart < file.size || carry.length > 0; windowStart += MAX) {
    const windowEnd = Math.min(windowStart + MAX, file.size);
    let buf: Uint8Array;
    let bufOffset: number;
    if (carry.length > 0) {
      const fresh = new Uint8Array(await file.slice(windowStart, windowEnd).arrayBuffer());
      buf = new Uint8Array(carry.length + fresh.length);
      buf.set(carry, 0);
      buf.set(fresh, carry.length);
      bufOffset = carryOffset;
    } else {
      buf = new Uint8Array(await file.slice(windowStart, windowEnd).arrayBuffer());
      bufOffset = windowStart;
    }

    let start = 0;
    let hash = 0;
    let lastCut = 0;
    for (let i = 0; i < buf.length; i++) {
      const inPos = i - WINDOW;
      if (inPos >= 0) hash ^= GEAR[buf[inPos]];
      hash = (hash ^ GEAR[buf[i]]) >>> 0;
      const pos = i + 1;
      if (pos - start >= MIN && ((hash & MASK) === 0 || pos - start >= MAX)) {
        boundaries.push({ id: id++, offset: bufOffset + start, size: pos - start });
        start = pos;
        lastCut = pos;
      }
    }
    // tail (uncut remainder) carries into the next window; force a final
    // boundary at end-of-file on the last window
    const remainder = buf.length - lastCut > 0 ? buf.length - lastCut : 0;
    if (windowEnd >= file.size) {
      if (remainder > 0) boundaries.push({ id: id++, offset: bufOffset + lastCut, size: remainder });
      carry = new Uint8Array(0);
    } else if (remainder > 0) {
      carry = buf.slice(lastCut);
      carryOffset = bufOffset + lastCut;
    } else {
      carry = new Uint8Array(0);
    }
    onProgress?.(windowEnd);
  }
  return boundaries;
}
