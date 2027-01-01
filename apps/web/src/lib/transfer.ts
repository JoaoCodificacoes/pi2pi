// π2π transfer engine — multi-file rooms (M8b).
//
// Sender: CDC-chunks every file into one global ledger (the ledger IS the
// container), SHA-256 + ratcheted AES-GCM per chunk, stripes across N
// parallel ordered DataChannels with bufferedAmount backpressure, re-sends
// receiver-reported gaps.
//
// Receiver: decrypt → GCM-verify → SHA-256 → write at offset. Destinations:
//  - FSA directory mode (Chromium): each file streamed to disk, flat memory
//  - memory mode: per-file buffers, packaged as a single zip (fflate) on
//    finish for multi-file drops, direct download for single files.

import {
  type Frame,
  FrameType,
  decodeChunkFrame,
  decodeFrame,
  decodeIdList,
  decodeLedger,
  encodeChunkFrame,
  encodeFrame,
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

// deflate-raw via native CompressionStream (zstd-WASM is a drop-in swap
// behind this same helper when we want max ratio)
async function deflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream('deflate-raw');
  const w = cs.writable.getWriter();
  void w.write(bytes);
  void w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

// ---------------- arming (sender-side, before any peer joins) ----------------

export interface ArmedTransfer {
  ledger: LedgerEntry;
  seed: Uint8Array<ArrayBuffer>;
  merkleRoot: Uint8Array<ArrayBuffer>;
}

/** Build the multi-file ledger: CDC chunk every file, hash every chunk,
 *  Merkle over all leaves. Bounded memory — reads MAX-size windows. */
export async function armTransfer(
  files: File[],
  onProgress?: (bytes: number) => void
): Promise<ArmedTransfer> {
  const fileEntries: { name: string; size: number }[] = [];
  const chunkEntries: LedgerEntry['chunks'] = [];
  const leaves: Uint8Array<ArrayBuffer>[] = [];
  let nextId = 0;
  let totalSize = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const file = files[fileIdx];
    fileEntries.push({ name: file.name, size: file.size });
    totalSize += file.size;
    const boundaries = await chunkFile(file);
    for (const b of boundaries) {
      const bytes = new Uint8Array(await file.slice(b.offset, b.offset + b.size).arrayBuffer());
      const hash = await sha256(bytes);
      leaves.push(hash);
      chunkEntries.push({
        id: nextId++,
        fileIdx,
        offset: b.offset,
        size: b.size,
        encoding: shouldCompress(bytes) ? 1 : 0, // 0 STORE, 1 DEFLATE-RAW
        sha256: b64uEncode(hash),
      });
    }
    onProgress?.(totalSize);
  }

  const root = await merkleRoot(leaves);
  const seed = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(seed);
  const noncePrefix = new Uint8Array(new ArrayBuffer(8));
  crypto.getRandomValues(noncePrefix);

  const ledger: LedgerEntry = {
    files: fileEntries,
    totalSize,
    merkleRoot: b64uEncode(root),
    noncePrefix: b64uEncode(noncePrefix),
    chunks: chunkEntries,
  };
  return { ledger, seed, merkleRoot: root };
}

// ---------------- sender ----------------

export class Sender {
  private channels: RTCDataChannel[] = [];
  private keys: Uint8Array<ArrayBuffer>[] = [];
  private haveSet = new Set<number>();
  private noncePrefix!: Uint8Array<ArrayBuffer>;
  private files: File[] = [];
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

  /** Called when the receiver's control channel (id 0) opens. */
  async start(files: File[], ledger: LedgerEntry, onProgress: (p: Progress) => void): Promise<void> {
    this.files = files;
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
      const payload = await this.readAndEncode(chunk);
      ch.send(payload);
      sent += chunk.size;
      onProgress({ sent, total: ledger.totalSize });
      if (chunk.id % 32 === 0) await new Promise((r) => setTimeout(r, 0));
    }

    // reliability loop: serve HAVE-reported gaps until the receiver has 100%
    for (let round = 0; round < 64; round++) {
      const missing = ledger.chunks.filter((c) => !this.haveSet.has(c.id));
      if (missing.length === 0) return;
      await this.serveChunks(missing);
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('receiver did not complete after retries');
  }

  private async readAndEncode(chunk: LedgerEntry['chunks'][number]): Promise<Uint8Array<ArrayBuffer>> {
    const file = this.files[chunk.fileIdx];
    const bytes = new Uint8Array(
      await file.slice(chunk.offset, chunk.offset + chunk.size).arrayBuffer()
    );
    const payload = chunk.encoding === 1 ? await deflate(bytes) : bytes;
    const nonce = makeNonce(this.noncePrefix, chunk.id);
    const ct = await encryptChunk(this.keys[chunk.id], nonce, payload);
    return encodeChunkFrame(chunk.id, nonce, ct);
  }

  private async serveChunks(chunks: LedgerEntry['chunks']): Promise<void> {
    for (const chunk of chunks) {
      const ch = this.dataChannelFor(chunk.id);
      await this.waitDrain(ch);
      ch.send(await this.readAndEncode(chunk));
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

// ---------------- receiver ----------------

export interface CaughtFile {
  blob: Blob;
  name: string;
}

/** Receiver: decrypt + verify + assemble. Memory mode packages multi-file
 *  drops as a single zip (fflate); FSA mode streams each file to disk. */
export class Receiver {
  ledger: LedgerEntry | null = null;
  private keys: Uint8Array<ArrayBuffer>[] = [];
  private have = new Set<number>();
  private acked = new Set<number>();
  private received = 0;
  private fileBuffers: Uint8Array<ArrayBuffer>[] = []; // memory mode
  private writers: (FileSystemWritableFileStream | null)[] = []; // FSA mode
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

  /** Pick the destination: FSA file (single) / directory (multi), or memory.
   *  `?test` in the URL forces memory mode (headless browsers have no
   *  save-picker UI to click through). */
  async openDestination(): Promise<'fsa' | 'memory'> {
    if (typeof location !== 'undefined' && location.search.includes('test')) {
      this.fileBuffers = this.ledger
        ? this.ledger.files.map((f) => new Uint8Array(new ArrayBuffer(f.size)))
        : [];
      return 'memory';
    }
    const w = globalThis as unknown as {
      showSaveFilePicker?: (o: object) => Promise<FileSystemFileHandle>;
      showDirectoryPicker?: (o: object) => Promise<FileSystemDirectoryHandle>;
    };
    if (this.ledger && this.ledger.files.length > 1 && w.showDirectoryPicker) {
      try {
        const dir = await w.showDirectoryPicker({ mode: 'readwrite' });
        this.writers = [];
        for (const f of this.ledger.files) {
          // path-named entries ("folder/sub/file.txt") need nested dirs
          const parts = f.name.split('/');
          const fileName = parts.pop()!;
          let d: FileSystemDirectoryHandle = dir;
          for (const part of parts) {
            d = await d.getDirectoryHandle(part, { create: true });
          }
          const handle = await d.getFileHandle(fileName, { create: true });
          this.writers.push(await handle.createWritable());
        }
        this.useFsa = true;
        return 'fsa';
      } catch {
        // dismissed -> memory fallback
      }
    } else if (this.ledger && this.ledger.files.length === 1 && w.showSaveFilePicker) {
      try {
        const handle = await w.showSaveFilePicker({
          suggestedName: this.ledger.files[0].name,
        });
        this.writers = [await handle.createWritable()];
        this.useFsa = true;
        return 'fsa';
      } catch {
        // dismissed -> memory fallback
      }
    }
    // memory mode: per-file buffers (warned in UI for huge drops)
    this.fileBuffers = this.ledger
      ? this.ledger.files.map((f) => new Uint8Array(new ArrayBuffer(f.size)))
      : [];
    return 'memory';
  }

  /** Process one CHUNK frame. Returns true when everything is caught. */
  async onChunk(frame: Frame, onProgress: (p: Progress) => void): Promise<boolean> {
    if (!this.ledger) return false;
    const { chunkId, nonce, ciphertext } = decodeChunkFrame(frame.payload);
    if (this.have.has(chunkId)) return this.isComplete();
    const meta = this.ledger.chunks[chunkId];
    if (!meta) return this.isComplete();

    const payload = await decryptChunk(this.keys[chunkId], nonce, ciphertext); // GCM verifies
    const plaintext = await decompressIf(meta.encoding as 0 | 1, payload);
    const hash = await sha256(plaintext);
    if (b64uEncode(hash) !== meta.sha256) return this.isComplete(); // mismatch — drop

    if (this.useFsa && this.writers[meta.fileIdx]) {
      await this.writers[meta.fileIdx]!.write({
        type: 'write',
        position: meta.offset,
        data: plaintext,
      });
    } else if (this.fileBuffers[meta.fileIdx]) {
      this.fileBuffers[meta.fileIdx].set(plaintext, meta.offset); // copy at offset
    }
    this.have.add(chunkId);
    this.received += meta.size;
    onProgress({ sent: this.received, total: this.ledger.totalSize });
    return this.isComplete();
  }

  /** ACK the sender: HAVE frames for newly-validated chunks (diff-based). */
  ackBatch(control: RTCDataChannel): void {
    const fresh = [...this.have].filter((id) => !this.acked.has(id));
    for (let i = 0; i < fresh.length; i += 64) {
      const batch = fresh.slice(i, i + 64);
      control.send(encodeIdList(FrameType.HAVE, batch));
      batch.forEach((id) => this.acked.add(id));
    }
  }

  /** Ask the sender for gaps (resume/reconnect). */
  requestMissing(control: RTCDataChannel): void {
    if (!this.ledger) return;
    const missing = this.ledger.chunks.filter((c) => !this.have.has(c.id)).map((c) => c.id);
    for (let i = 0; i < missing.length; i += 64) {
      control.send(encodeIdList(FrameType.REQUEST, missing.slice(i, i + 64)));
    }
  }

  isComplete(): boolean {
    return !!this.ledger && this.received >= this.ledger.totalSize;
  }

  /** Finish: close disk writers, or package the memory buffers (zip for
   *  multi-file drops, direct download for single files). */
  async finish(): Promise<CaughtFile | null> {
    if (!this.ledger) return null;
    if (this.useFsa) {
      for (const w of this.writers) {
        try {
          await w?.close();
        } catch {
          /* already closed */
        }
      }
      return null; // on disk
    }
    if (this.ledger.files.length === 1) {
      return { blob: new Blob([this.fileBuffers[0]]), name: this.ledger.files[0].name };
    }
    // multi-file memory mode: package as one zip
    const { zipSync } = await import('fflate');
    const entries: Record<string, Uint8Array<ArrayBuffer>> = {};
    this.ledger.files.forEach((f, i) => (entries[f.name] = this.fileBuffers[i]));
    const zipped = zipSync(entries) as Uint8Array<ArrayBuffer>;
    return { blob: new Blob([zipped]), name: 'pi2pi-drop.zip' };
  }
}

export { encodeFrame, decodeFrame };
