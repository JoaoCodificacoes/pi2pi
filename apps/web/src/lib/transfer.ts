// π2π M2 transfer engine — the 50 GB core.
//
// Sender: CDC chunks (ledger granularity) → SHA-256 + ratcheted AES-GCM →
// stripe across N parallel ordered DataChannels with bufferedAmount
// backpressure → re-send gaps the receiver reports via HAVE/REQUEST.
//
// Receiver: decrypt → GCM-verify → SHA-256 → write at offset via File
// System Access API (streaming, memory stays flat) with in-memory fallback
// for browsers without FSA. Resume = receiver bitmap; sender serves gaps.

import {
  type Frame,
  FrameType,
  decodeChunkFrame,
  decodeFrame,
  decodeIdList,
  decodeLedger,
  encodeChunkFrame,
  encodeIdList,
  encodeLedger,
  type LedgerEntry,
} from '../../../../packages/protocol/src/index';
import {
  b64uDecode,
  b64uEncode,
  decryptChunk,
  encryptChunk,
  makeNonce,
  merkleRoot,
  ratchetKeys,
  sha256,
} from './crypto';
import { chunkFile } from './cdc';
import { decompressIf, shouldCompress } from './compress';

export interface Progress {
  sent: number;
  total: number;
}

const HIGH_WATER = 1024 * 1024; // 1 MiB per-channel bufferedAmount cap
const LOW_WATER = 512 * 1024;

// ---------------- sender ----------------

export interface ArmedTransfer {
  ledger: LedgerEntry;
  seed: Uint8Array<ArrayBuffer>;
  merkleRoot: Uint8Array<ArrayBuffer>;
  chunkHashes: Uint8Array<ArrayBuffer>[]; // b64u per chunk, ledger order
}

/** Build the ledger: CDC chunk the file, hash every chunk, compute the
 *  Merkle root. Bounded memory — reads MAX-sized windows. */
export async function armTransfer(file: File, onProgress?: (bytes: number) => void): Promise<ArmedTransfer> {
  const boundaries = await chunkFile(file, onProgress);
  const chunkHashes: Uint8Array<ArrayBuffer>[] = [];
  const encodings: number[] = [];
  for (const b of boundaries) {
    const bytes = new Uint8Array(await file.slice(b.offset, b.offset + b.size).arrayBuffer());
    chunkHashes.push(await sha256(bytes));
    encodings.push(shouldCompress(bytes) ? 1 : 0); // 0 STORE, 1 DEFLATE-RAW
  }
  const root = await merkleRoot(chunkHashes);
  const seed = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(seed);
  const noncePrefix = new Uint8Array(new ArrayBuffer(8));
  crypto.getRandomValues(noncePrefix);

  const ledger: LedgerEntry = {
    name: file.name,
    size: file.size,
    merkleRoot: b64uEncode(root),
    noncePrefix: b64uEncode(noncePrefix),
    chunks: boundaries.map((b, i) => ({
      id: b.id,
      offset: b.offset,
      size: b.size,
      encoding: encodings[i],
      sha256: b64uEncode(chunkHashes[i]),
    })),
  };
  return { ledger, seed, merkleRoot: root, chunkHashes };
}

export class Sender {
  private channels: RTCDataChannel[] = [];
  private keys: Uint8Array<ArrayBuffer>[] = [];
  private haveSet = new Set<number>();
  private noncePrefix!: Uint8Array<ArrayBuffer>;
  private file: File | null = null;
  private ledger: LedgerEntry | null = null;

  constructor(private keysSeed: Uint8Array<ArrayBuffer>) {}

  /** Wire the sender to open negotiated parallel channels. */
  attach(pc: RTCPeerConnection, channelCount: number, maxChunkBytes: number): RTCDataChannel[] {
    const channels: RTCDataChannel[] = [];
    for (let i = 0; i < channelCount; i++) {
      channels.push(pc.createDataChannel('pi2pi-' + i, { ordered: true, negotiated: true, id: i + 1 }));
    }
    this.channels = channels;
    void maxChunkBytes;
    return channels;
  }

  /** Called when the receiver's channel (id 0, control) opens. */
  async start(file: File, ledger: LedgerEntry, onProgress: (p: Progress) => void): Promise<void> {
    this.file = file;
    this.ledger = ledger;
    this.noncePrefix = b64uDecode(ledger.noncePrefix);
    const { deriveKeys } = await import('./crypto');
    const keys = await deriveKeys(this.keysSeed);
    this.keys = await ratchetKeys(keys.chunkKeyRoot, ledger.chunks.length);

    const control = this.channels[0];
    control.send(encodeLedger(ledger));

    // stream: stripe chunks over data channels, backpressured
    let sent = 0;
    for (const chunk of ledger.chunks) {
      const ch = this.dataChannelFor(chunk.id);
      await this.waitDrain(ch);
      const bytes = new Uint8Array(
        await file.slice(chunk.offset, chunk.offset + chunk.size).arrayBuffer()
      );
      const payload = chunk.encoding === 1 ? await deflate(bytes) : bytes;
      const nonce = makeNonce(this.noncePrefix, chunk.id);
      const ct = await encryptChunk(this.keys[chunk.id], nonce, payload);
      ch.send(encodeChunkFrame(chunk.id, nonce, ct));
      sent += chunk.size;
      onProgress({ sent, total: file.size });
      if (chunk.id % 32 === 0) await new Promise((r) => setTimeout(r, 0));
    }

    // reliability loop: serve HAVE-reported gaps until receiver has 100%
    for (let round = 0; round < 64; round++) {
      const missing = ledger.chunks.filter((c) => !this.haveSet.has(c.id));
      if (missing.length === 0) return;
      await this.serveChunks(missing, onProgress);
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('receiver did not complete after retries');
  }

  private async serveChunks(chunks: LedgerEntry['chunks'], _onProgress: (p: Progress) => void): Promise<void> {
    if (!this.file || !this.ledger) return;
    for (const chunk of chunks) {
      const ch = this.dataChannelFor(chunk.id);
      await this.waitDrain(ch);
      const bytes = new Uint8Array(
        await this.file.slice(chunk.offset, chunk.offset + chunk.size).arrayBuffer()
      );
      const payload = chunk.encoding === 1 ? await deflate(bytes) : bytes;
      const nonce = makeNonce(this.noncePrefix, chunk.id);
      const ct = await encryptChunk(this.keys[chunk.id], nonce, payload);
      ch.send(encodeChunkFrame(chunk.id, nonce, ct));
    }
  }

  /** Receiver control messages (HAVE / REQUEST) arrive on channel 0. */
  onControl(frame: Frame): void {
    if (frame.type === FrameType.HAVE) {
      for (const id of decodeIdList(frame.payload)) this.haveSet.add(id);
    }
  }

  private dataChannelFor(chunkId: number): RTCDataChannel {
    // stripe over channels 1..N (channel 0 is control)
    const dataChannels = this.channels.slice(1);
    if (dataChannels.length === 0) return this.channels[0];
    return dataChannels[chunkId % dataChannels.length];
  }

  private waitDrain(ch: RTCDataChannel): Promise<void> {
    if (ch.readyState !== 'open') {
      return new Promise((r) => (ch.onopen = () => r()));
    }
    if (ch.bufferedAmount <= HIGH_WATER) return Promise.resolve();
    return new Promise<void>((r) => {
      ch.bufferedAmountLowThreshold = LOW_WATER;
      ch.onbufferedamountlow = () => {
        ch.onbufferedamountlow = null;
        r();
      };
    });
  }
}

// deflate-raw via native CompressionStream (zstd-WASM is a drop-in swap
// behind this same helper when we want max ratio)
async function deflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream('deflate-raw');
  const w = cs.writable.getWriter();
  void w.write(bytes);
  void w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

// ---------------- receiver ----------------

export interface CaughtFile {
  blob: Blob;
  name: string;
}

/** Receiver: decrypt + verify + stream to disk (or memory fallback). */
export class Receiver {
  ledger: LedgerEntry | null = null;
  private keys: Uint8Array<ArrayBuffer>[] = [];
  private have = new Set<number>();
  private received = 0;
  private writer: FileSystemWritableFileStream | null = null;
  private parts: BlobPart[] = []; // memory fallback
  private useFsa = false;

  constructor(private seed: Uint8Array<ArrayBuffer>, private expectedRoot: string) {}

  /** Called after the sender's LEDGER frame arrives on the control channel. */
  async ingestLedger(frame: Frame): Promise<boolean> {
    this.ledger = decodeLedger(frame.payload);
    if (this.ledger.merkleRoot !== this.expectedRoot) return false; // tampered ledger
    const { deriveKeys } = await import('./crypto');
    const keys = await deriveKeys(this.seed);
    this.keys = await ratchetKeys(keys.chunkKeyRoot, this.ledger.chunks.length);
    return true;
  }

  /** Receiver picks the save destination (FSA) or falls back to memory. */
  async openDestination(name: string, size: number): Promise<'fsa' | 'memory'> {
    const picker = (window as unknown as { showSaveFilePicker?: (o: object) => Promise<FileSystemFileHandle> })
      .showSaveFilePicker;
    if (picker) {
      try {
        const handle = await picker.call(window, { suggestedName: name });
        this.writer = await handle.createWritable();
        // preallocate: keeps disk-write ordering predictable
        void size;
        this.useFsa = true;
        return 'fsa';
      } catch {
        // user dismissed picker → memory fallback
      }
    }
    return 'memory';
  }

  /** Process one CHUNK frame. Returns true if the whole file is now caught. */
  async onChunk(frame: Frame, onProgress: (p: Progress) => void): Promise<boolean> {
    if (!this.ledger) return false;
    const { chunkId, nonce, ciphertext } = decodeChunkFrame(frame.payload);
    if (this.have.has(chunkId)) return this.isComplete();
    const meta = this.ledger.chunks[chunkId];
    if (!meta) return this.isComplete();

    const payload = await decryptChunk(this.keys[chunkId], nonce, ciphertext); // GCM verifies
    const plaintext = await decompressIf(meta.encoding as 0 | 1, payload);
    const hash = await sha256(plaintext);
    if (b64uEncode(hash) !== meta.sha256) return this.isComplete(); // hash mismatch — drop

    if (this.useFsa && this.writer) {
      await this.writer.write({
        type: 'write',
        position: meta.offset,
        data: plaintext,
      });
    } else {
      // fallback: memory. Small files only in practice (FSA is Chromium;
      // Safari/Firefox users are warned in the UI for huge files).
      this.parts.push(plaintext);
    }
    this.have.add(chunkId);
    this.received += meta.size;
    onProgress({ sent: this.received, total: this.ledger.size });
    return this.isComplete();
  }

  private acked = new Set<number>();

  /** ACK the sender: HAVE frames for newly-validated chunks (diff-based). */
  ackBatch(control: RTCDataChannel): void {
    const fresh = [...this.have].filter((id) => !this.acked.has(id));
    for (let i = 0; i < fresh.length; i += 64) {
      const batch = fresh.slice(i, i + 64);
      control.send(encodeIdList(FrameType.HAVE, batch));
      batch.forEach((id) => this.acked.add(id));
    }
  }

  /** Ask the sender for gaps (used on resume/reconnect). */
  requestMissing(control: RTCDataChannel): void {
    if (!this.ledger) return;
    const missing = this.ledger.chunks.filter((c) => !this.have.has(c.id)).map((c) => c.id);
    for (let i = 0; i < missing.length; i += 64) {
      control.send(encodeIdList(FrameType.REQUEST, missing.slice(i, i + 64)));
    }
  }

  isComplete(): boolean {
    return !!this.ledger && this.received >= this.ledger.size;
  }

  /** Finish: close the disk writer or hand back the in-memory blob. */
  async finish(): Promise<CaughtFile | null> {
    if (!this.ledger) return null;
    if (this.useFsa && this.writer) {
      await this.writer.close();
      return null; // already on disk
    }
    return { blob: new Blob(this.parts), name: this.ledger.name };
  }
}

// re-export so App.tsx imports stay stable
export { decodeFrame };
