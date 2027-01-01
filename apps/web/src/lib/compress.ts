// π2π M5 — content-aware compression (PLAN §3, SPEC §4).
//
// Sniff a sample of each chunk: high-entropy / known-compressed magic bytes
// (video, images, archives) pass through STORE'd; text-like chunks get
// deflated with the native CompressionStream (zstd-WASM is a M5+ swap-in
// behind the same interface). Compression happens BEFORE encryption.
//
// Decision is per-chunk, decided by the sender, recorded in the ledger —
// the receiver just reads the flag and decompresses after GCM verify.

// magic-byte signatures for known-incompressible formats
const INCOMPRESSIBLE_MAGIC: [number, Uint8Array][] = [
  [0, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], // mkv/webm
  [0, new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])], // mp4/mov
  [0, new Uint8Array([0xff, 0xd8, 0xff])], // jpeg
  [0, new Uint8Array([0x89, 0x50, 0x4e, 0x47])], // png
  [0, new Uint8Array([0x47, 0x49, 0x46, 0x38])], // gif
  [0, new Uint8Array([0x42, 0x4d])], // bmp
  [0, new Uint8Array([0x52, 0x49, 0x46, 0x46])], // wav/avi (riff)
  [0, new Uint8Array([0x50, 0x4b, 0x03, 0x04])], // zip/docx/jar
  [0, new Uint8Array([0x1f, 0x8b])], // gzip
  [0, new Uint8Array([0x28, 0xb5, 0x2f, 0xfd])], // zstd
  [0, new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])], // 7z
  [0, new Uint8Array([0x52, 0x61, 0x72, 0x21])], // rar
  [0, new Uint8Array([0x25, 0x50, 0x44, 0x46])], // pdf (already packed)
];

export type Encoding = 0 | 1; // 0 STORE, 1 DEFLATE-RAW

function matchesMagic(sample: Uint8Array): boolean {
  for (const [off, magic] of INCOMPRESSIBLE_MAGIC) {
    if (sample.length < off + magic.length) continue;
    let ok = true;
    for (let i = 0; i < magic.length; i++) {
      if (sample[off + i] !== magic[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// Shannon entropy over the byte histogram of a 64 KiB sample, in bits/byte.
function entropy(sample: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (const b of sample) hist[b]++;
  let h = 0;
  for (const c of hist) {
    if (c === 0) continue;
    const p = c / sample.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Decide whether a chunk is worth compressing (cheap: one 64 KiB sample). */
export function shouldCompress(chunk: Uint8Array): boolean {
  const sample = chunk.subarray(0, Math.min(65536, chunk.length));
  if (matchesMagic(sample)) return false;
  const h = entropy(sample);
  // >7.2 bits/byte is effectively random (encrypted/already-packed) —
  // deflate would add ~0.1% overhead and burn CPU for nothing
  return h < 7.2;
}

/** Deflate-raw via the native CompressionStream. Compress only if it
 *  actually helps (>=2% saving) — otherwise STORE. */
export async function compressMaybe(
  chunk: Uint8Array<ArrayBuffer>
): Promise<{ encoding: Encoding; data: Uint8Array<ArrayBuffer> }> {
  if (!shouldCompress(chunk)) return { encoding: 0, data: chunk };
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    void writer.write(chunk);
    void writer.close();
    const out = new Uint8Array(new Uint8Array(await new Response(cs.readable).arrayBuffer()));
    // keep compressed only on a real win
    if (out.length < chunk.length * 0.98) return { encoding: 1, data: out };
    return { encoding: 0, data: chunk };
  } catch {
    return { encoding: 0, data: chunk };
  }
}

export async function decompressIf(
  encoding: Encoding,
  data: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  if (encoding === 0) return data;
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  void writer.write(data);
  void writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(buf);
}
