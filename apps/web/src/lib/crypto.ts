// π2π crypto — capability link: seed → HKDF keys, Signal-style hash ratchet,
// AES-GCM per chunk. The seed lives only in the URL fragment and never
// reaches the Worker. See SPEC §5.

const enc = new TextEncoder();

export function randomSeed(): Uint8Array<ArrayBuffer> {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  return seed;
}

// base64url helpers (fragment-safe)
export function b64uEncode(bytes: Uint8Array<ArrayBuffer>): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(s: string): Uint8Array<ArrayBuffer> {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hkdf(seed: Uint8Array<ArrayBuffer>, info: string, length = 32): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) },
    key,
    length * 8
  );
  return new Uint8Array(bits);
}

export interface Keys {
  ledgerKey: Uint8Array<ArrayBuffer>; // encrypts the LEDGER frame
  chunkKeyRoot: Uint8Array<ArrayBuffer>; // ratchet root: K_i = SHA-256(K_{i-1})
}

export async function deriveKeys(seed: Uint8Array<ArrayBuffer>): Promise<Keys> {
  return {
    ledgerKey: await hkdf(seed, 'pi2pi-ledger'),
    chunkKeyRoot: await hkdf(seed, 'pi2pi-chunk-root'),
  };
}

// Ratchet: derive the first `count` chunk keys. Sequential by design —
// compromise of K_i exposes no other chunk. (~12,800 keys for 50 GB @ 256 KiB.)
export async function ratchetKeys(root: Uint8Array<ArrayBuffer>, count: number): Promise<Uint8Array<ArrayBuffer>[]> {
  const keys: Uint8Array<ArrayBuffer>[] = [];
  let prev = root;
  for (let i = 0; i < count; i++) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', prev));
    keys.push(h);
    prev = h;
  }
  return keys;
}

// 96-bit GCM nonce: 8-byte per-transfer prefix + 4-byte chunk counter.
export function makeNonce(prefix: Uint8Array<ArrayBuffer>, counter: number): Uint8Array<ArrayBuffer> {
  const n = new Uint8Array(12);
  n.set(prefix.subarray(0, 8), 0);
  new DataView(n.buffer).setUint32(8, counter, false);
  return n;
}

export async function encryptChunk(
  key: Uint8Array<ArrayBuffer>, nonce: Uint8Array<ArrayBuffer>, plaintext: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const ck = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, ck, plaintext);
  return new Uint8Array(ct);
}

export async function decryptChunk(
  key: Uint8Array<ArrayBuffer>, nonce: Uint8Array<ArrayBuffer>, ciphertext: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const ck = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, ck, ciphertext);
  return new Uint8Array(pt);
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

// ---- Merkle tree over chunk hashes (SPEC §6.1) ----
export async function merkleRoot(leaves: Uint8Array<ArrayBuffer>[]): Promise<Uint8Array<ArrayBuffer>> {
  if (leaves.length === 0) return sha256(new Uint8Array(0));
  let level = leaves;
  while (level.length > 1) {
    const next: Uint8Array<ArrayBuffer>[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i];
      const b = level[i + 1] ?? a; // duplicate last leaf on odd counts
      const cat = new Uint8Array(new ArrayBuffer(64));
      cat.set(a, 0);
      cat.set(b, 32);
      next.push(await sha256(cat));
    }
    level = next;
  }
  return level[0];
}

// ---- link fragments ----
export interface LinkKeys {
  k: string; // seed, base64url
  m: string; // merkle root, base64url
}

export function buildLink(origin: string, roomCode: string, seed: Uint8Array<ArrayBuffer>, root: Uint8Array<ArrayBuffer>): string {
  return `${origin}/r/${roomCode}#k=${b64uEncode(seed)}&m=${b64uEncode(root)}`;
}

export function parseLinkFragment(): LinkKeys | null {
  const frag = location.hash.slice(1);
  if (!frag) return null;
  const params = new URLSearchParams(frag);
  const k = params.get('k');
  const m = params.get('m');
  return k && m ? { k, m } : null;
}
