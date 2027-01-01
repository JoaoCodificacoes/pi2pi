// π2π protocol v1 — shared types and frame codec.
// Full byte layouts: packages/protocol/SPEC.md
//
// M2 amendment: frame length is u32 LE (chunks up to 512 KiB must fit in a
// single frame; the M1 u16 draft was undersized). Ledger chunk == wire chunk
// at ~256 KiB (browser SCTP max message size).

export const PROTO_VERSION = 0x02;

// ---- control frame types (ch0) ----
export const FrameType = {
  HELLO: 0x01,
  LEDGER: 0x02,
  LEDGER_ACK: 0x03,
  READY: 0x04,
  REQUEST: 0x10,
  HAVE: 0x11,
  ACK_BITMAP: 0x12,
  CHUNK_MISSING: 0x13,
  CANCEL: 0x14,
  CHUNK: 0x20,
} as const;

export interface Frame {
  version: number;
  type: number;
  payload: Uint8Array<ArrayBuffer>;
}

export function encodeFrame(type: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  if (payload.length > 0xffffffff) throw new Error('payload too large');
  const buf = new Uint8Array(new ArrayBuffer(8 + payload.length));
  buf[0] = PROTO_VERSION;
  buf[1] = type;
  new DataView(buf.buffer).setUint32(4, payload.length, true);
  buf.set(payload, 8);
  return buf;
}

export function decodeFrame(data: ArrayBuffer): Frame {
  const buf = new Uint8Array(data);
  if (buf.length < 8) throw new Error('frame too short');
  const view = new DataView(data);
  const version = buf[0];
  const type = buf[1];
  const length = view.getUint32(4, true);
  if (buf.length < 8 + length) throw new Error('truncated frame');
  const payload = buf.subarray(8, 8 + length);
  // subarray shares the WS ArrayBuffer — copy into a fresh one so callers
  // get a detached-safe Uint8Array<ArrayBuffer>
  const copy = new Uint8Array(new ArrayBuffer(length));
  copy.set(payload);
  return { version, type, payload: copy };
}

// ---- chunk frame payload: [u32 chunkId][12B GCM nonce][ciphertext+tag] ----
export function encodeChunkFrame(chunkId: number, nonce: Uint8Array, ciphertext: Uint8Array): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(new ArrayBuffer(4 + 12 + ciphertext.length));
  new DataView(payload.buffer).setUint32(0, chunkId, true);
  payload.set(nonce, 4);
  payload.set(ciphertext, 16);
  return encodeFrame(FrameType.CHUNK, payload);
}

export function decodeChunkFrame(payload: Uint8Array<ArrayBuffer>): {
  chunkId: number;
  nonce: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
} {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const chunkId = view.getUint32(0, true);
  const nonce = payload.subarray(4, 16);
  const ciphertext = payload.subarray(16);
  const copyN = new Uint8Array(new ArrayBuffer(12));
  copyN.set(nonce);
  const copyC = new Uint8Array(new ArrayBuffer(ciphertext.length));
  copyC.set(ciphertext);
  return { chunkId, nonce: copyN, ciphertext: copyC };
}

// ---- REQUEST / HAVE: [u8 count][count × u32 chunkId] ----
export function encodeIdList(type: number, ids: number[]): Uint8Array<ArrayBuffer> {
  if (ids.length > 255) throw new Error('too many ids');
  const payload = new Uint8Array(new ArrayBuffer(1 + ids.length * 4));
  payload[0] = ids.length;
  const view = new DataView(payload.buffer);
  ids.forEach((id, i) => view.setUint32(1 + i * 4, id, true));
  return encodeFrame(type, payload);
}

export function decodeIdList(payload: Uint8Array<ArrayBuffer>): number[] {
  const count = payload[0];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const ids: number[] = [];
  for (let i = 0; i < count; i++) ids.push(view.getUint32(1 + i * 4, true));
  return ids;
}

// ---- HELLO payload (SPEC §3) ----
export interface HelloCaps {
  role: 'sender' | 'receiver';
  dataChannels: number;
  maxChunkBytes: number;
  caps: number; // bit0 FSA-write, bit1 zstd, bit2 swarm, bit3 delta-resync
}

export function encodeHello(c: HelloCaps): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(10));
  b[0] = PROTO_VERSION;
  b[1] = c.role === 'sender' ? 0 : 1;
  new DataView(b.buffer).setUint16(6, c.maxChunkBytes, true);
  b[8] = c.dataChannels;
  b[9] = c.caps;
  return encodeFrame(FrameType.HELLO, b);
}

// ---- LEDGER payload (M2: JSON, encrypted with ledgerKey; M3 packs it
// per SPEC §4). Merkle leaves = chunk hashes in ledger order; the root is
// pinned in the link fragment, so a tampered ledger can never verify. ----
export interface LedgerEntry {
  // M8b: multi-file rooms. The ledger IS the container — files[] is the
  // directory, chunks carry a fileIdx. Receiver packages them either as
  // separate files (FSA directory) or a single zip (fflate, memory mode).
  files: { name: string; size: number }[];
  totalSize: number;
  merkleRoot: string; // b64u — must equal the link's m param
  noncePrefix: string; // b64u — 8-byte GCM nonce prefix
  chunks: { id: number; fileIdx: number; offset: number; size: number; encoding: number; sha256: string }[];
}

export function encodeLedger(entry: LedgerEntry): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(entry));
  return encodeFrame(FrameType.LEDGER, json);
}

export function decodeLedger(payload: Uint8Array<ArrayBuffer>): LedgerEntry {
  return JSON.parse(new TextDecoder().decode(payload)) as LedgerEntry;
}

// ---- signaling (room WebSocket; JSON, tiny — never file bytes) ----
export type SignalMessage =
  | { kind: 'hello-role'; role: 'sender' | 'receiver'; ridx?: number }
  | { kind: 'sdp'; from: 'sender' | 'receiver'; sdp: string }
  | { kind: 'ice'; from: 'sender' | 'receiver'; candidate: RTCIceCandidateInit }
  | { kind: 'peer-left'; ridx?: number }
  | { kind: 'peer-joined'; ridx: number }
  | { kind: 'error'; message: string }
  | { kind: 'ice'; from: 'sender' | 'receiver'; to?: number; ridx?: number; candidate: RTCIceCandidateInit }
  | { kind: 'error'; message: string };
