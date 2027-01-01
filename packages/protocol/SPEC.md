# π2π Wire Protocol — SPEC v1

This document is the contract both peers build against. Version byte `0x02`
(M2: `0x01` → `0x02`; frame length widened u16 → u32, chunk sizing cut to
wire-sized 256 KiB CDC — see the M2 amendments in §2, §3, §4).

Design thesis: don't invent a protocol — recompose three proven ones:
URLs (addressing + capability), ZIP (universal container), BitTorrent
(swarm math) — unified by a content-addressed chunk ledger, hardened with
Merkle proofs, a Signal-style key ratchet, and optional macaroon caveats.

## 1. Transport

All data flows over WebRTC `RTCDataChannel`s on one `RTCPeerConnection`
per peer pair. Channels are specialized by role and negotiated in the
`HELLO` caps:

| Channel | Name | Config | Purpose |
|---|---|---|---|
| ch0 | control | `ordered:false, negotiated:true, id:0` | HELLO, LEDGER, REQUEST, HAVE (small, rare frames) |
| ch1..chN | data | `ordered:true, negotiated:true, id:1..N` (N = 4..8) | File chunk bytes, striped; stream position gives ordering, chunk header gives identity |
| chN+1 | ack | `ordered:false, negotiated:true, id:N+1` | ACK/HAVE bitmap deltas — kept off data channels so they never head-of-line block |

Control channels are SCTP-reliable: unordered delivery, no loss.
No JSON on any hot path; all frames binary, little-endian, `DataView` parsing.

## 2. Frame format

Every message on every channel:

```
offset  size  field
0       1     version     u8 = 0x02
1       1     type        u8 (per-table below)
2       2     reserved    zero (alignment; M1 draft used u16 length here)
4       4     length      u32 LE = payload length
8       ..    payload     `length` bytes
```

`data` channels carry a *chunk frame* (type 0x20) whose payload is:

```
offset  size  field
0       4     chunkId     u32 LE
4       12    nonce       GCM IV (12 bytes; counter-based, see §5)
16      ..    ciphertext  AES-GCM(chunk plaintext) + 16-byte tag appended
```

Chunk plaintext size: up to CHUNK_SIZE = 512 KiB (uncompressed view length
may differ from stored length for compressed files; the ledger records both,
see §4). Ledger chunk == wire chunk: chunks are content-defined at ~256 KiB
so every chunk fits a single SCTP message (browser max). Chunk ordering
within a stream is implicit: sender stripes chunk i
to channel `1 + (i mod N)`; the receiver reassembles by `chunkId`, so no
sequence numbers are needed on data frames.

## 3. Control frame types (ch0 / ack)

| Type | Name | Channel | Payload |
|---|---|---|---|
| 0x01 | HELLO | ch0 | binary struct below |
| 0x02 | LEDGER | ch0 | ledger struct, §4 |
| 0x03 | LEDGER_ACK | ch0 | sha256(ledger bytes) — confirms integrity |
| 0x04 | READY | ch0 | empty; sender begins scheduling |
| 0x10 | REQUEST | ch0 | u8 count + count × u32 chunkId (window ≤ 64 ids) |
| 0x11 | HAVE | ch0 | u8 count + count × u32 chunkId (chunks validated + written) |
| 0x12 | ACK_BITMAP | ack | delta-encoded bitmap, §6.2 |
| 0x13 | CHUNK_MISSING | ch0 | u8 count + u32 ids — sender's ledger vs receiver's bitmap gap repair |
| 0x14 | CANCEL | ch0 | transfer aborted; reason u8 (0 tab-closed, 1 expired, 2 user) |
| 0x15 | PEER_JOIN (v2) | ch0 | announced via room; swarm coordination |
| 0x20 | CHUNK (data) | ch1..N | chunk frame, §2 |

### HELLO payload

```
offset  size  field
0       1     protoVersion   u8 = 0x02
1       1     role           u8 (0 sender, 1 receiver)
2       4     reserved       zero (transferId deferred; M2 peer identity is the ledger root)
6       2     maxChunkBytes  u16 LE (min of both; sender adapts downward)
8       1     dataChannels   u8 N (agreed = min of both peers' HELLO)
9       1     caps           u8 bitmask: bit0 FSA-write, bit1 compression,
                               bit2 swarm, bit3 delta-resync
```

## 4. The ledger

One structure, four jobs: zip directory, piece map, resume state, dedupe
table. Sent as the LEDGER frame after HELLO, encrypted under the ratcheted
transfer key (chunk-key K0, §5) so the Worker never learns names/sizes.

```
offset  size  field
0       32    merkleRoot     see §6.1 — root over the chunk hash tree
32      4     fileCount      u32 LE
36      4     totalChunks    u32 LE
40      1     flags          u8 bitmask: bit0 multi-file zip container
41      ..    files[]
```

Each file entry:

```
offset  size  field
0       4     nameLen        u32 LE
4       ..    name           UTF-8 (plaintext in the encrypted ledger frame)
..      8     rawSize        u64 LE
..      8     storedSize     u64 LE (== rawSize unless compressed entry)
..      1     encoding       u8 (0 STORE, 1 DEFLATE-RAW)
..      1     mimeHint       u8 (from entropy sniffer; 0 unknown,
                             1 video, 2 image, 3 archive, 4 text, 5 other)
..      4     chunkCount     u32 LE
..      ..    chunkIds       chunkCount × u32 LE (content-addressed)
..      ..    chunkHashes    chunkCount × 32 B SHA-256
```

**Content-defined chunking (CDC):** files are split at content boundaries via
a rolling gear/BuzHash with target chunk size 256 KiB (min 64 KiB, max
512 KiB — cut for SCTP max message size so a chunk never fragments on the
wire). Chunk ids are assigned by the sender as the
ledger order index; chunk *hashes* are content addresses, enabling dedupe
(identical chunks across transfers or file versions skip re-send) and delta
resync. Merkle leaves are the chunk hashes in ledger order.

**M2 interim — ledger wire form:** the ledger is sent as a JSON document
encrypted under the transfer key (fields: `merkleRoot`, `noncePrefix`,
per-chunk `{id, offset, size, encoding, sha256}`). The packed binary layout
above is the target form; adoption is a non-breaking change (both peers
greet with `protoVersion 0x02`).

## 5. Encryption

- Transport: DTLS (mandatory in WebRTC).
- Content: AES-GCM per chunk. Keys derived by a hash ratchet seeded from the
  URL fragment (`k=<seed>`): the seed is stretched once with HKDF-SHA256
  into (ledgerKey, chunkKeyRoot); then `K_i = SHA-256(K_{i-1})` per chunk
  index i (ledger order). The ledger frame itself is encrypted with
  `chunkKeyRoot` so no server ever sees plaintext metadata.
- Nonce: 96-bit = 64-bit random per-transfer prefix (carried in the encrypted
  ledger as `noncePrefix`) in the high bytes + 32-bit chunk counter in the
  low bytes — never reused under the same key.
- Compression (deflate-raw, entropy-sniffed per chunk) happens BEFORE
  encryption; encrypted data is never
  compressed (it's incompressible).
- Compromise of any single chunk key exposes no other chunk (ratchet
  forward secrecy; the seed alone regenerates everything, and it never
  leaves the fragment).

## 6. The link

```
https://pi2pi.app/r/<roomCode>#k=<seed>&m=<merkleRoot>[&c=<caveatSig>]
```

- `roomCode`: 12+ chars base62 CSPRNG from the Worker (≥71 bits).
- `k`: seed (base64url, 32 bytes). Never sent to the Worker (fragments don't
  reach servers).
- `m`: base64url Merkle root — pinned in the link; every received chunk is
  verified against it via an inclusion proof path (32 hashes) carried in
  the LEDGER per chunk. If the root matches the link, the file is exactly
  what the sender armed — even if the sender's browser were compromised.
- `c` (optional): macaroon-style caveat set, HMAC'd with a key derived from
  the seed: `{exp: unix, maxCatches: u32 or 0=open}`. Receivers verify
  locally; no server round-trip. Absent by default (open links, 24h room
  TTL only).

### 6.1 Merkle proof

Each chunk's LEDGER entry implies a leaf at ledger position i. The sender
includes the audit path (siblings at each level) in the per-chunk metadata
chunk (the first chunk, id 0, carries paths for all chunks in compressed
form: total overhead ≈ 32 B × log2(totalChunks) × totalChunks ≈ 0.2% of
a 50 GB transfer). Receiver: `SHA256(L‖R)`-style climb must equal `m`.

### 6.2 ACK bitmap

Run-length + delta encoded over `totalChunks` bits. Sent on the ack channel
every 250 ms or every 32 chunks, whichever first; full bitmap on reconnect.

## 7. Transfer loop

```
receiver: connect → HELLO → LEDGER → LEDGER_ACK → READY
loop:     REQUEST(window ≤ 64 ids, never ahead of 1 MiB × N unacked bytes)
sender:   schedules preview-first (first 768 KiB of mimeHint=video/image
          first), then sequential with lookahead; rarest-first across peers
          in swarm mode (v2); chunk size + channel count tuned by an
          on-device bandit (UCB1 over getStats() reward = MB/s)
receiver: decrypt → GCM verify → Merkle-verify → SHA-256 dedupe check →
          write at offset (File System Access API; Service Worker
          fallback) → HAVE/ACK
resume:   new RTCPeerConnection in the same room → re-HELLO → receiver
          sends full bitmap → sender fills gaps only (O(1) restart);
          ICE restart preserves the peer connection across IP changes
```

## 8. Sender-side flow control

`File.slice()` reads of 64 KiB; per-channel `bufferedAmount` high-water
1 MiB, `bufferedAmountLowThreshold` 512 KiB, event-driven resume on
`bufferedamountlow`. Sender RAM stays flat (<100 MiB) for any file size.
`getStats()` polled at 1 s: flat `bytesSent` + growing `bufferedAmount`
means congestion-limited — throttle chunk production, notify the bandit.

## 9. Versioning

All frames carry a version byte; unknown types MUST be skipped gracefully
(frame length is self-describing). v2 additions (swarm PEER_*, fountain
encoding flags) must not alter v1 layout. A future R2 offline-fallback
tier (store-and-forward) reuses the ledger verbatim as the object manifest.

## 10. Explicit non-goals (v1)

FEC/redundant sends (SCTP retransmits), brotli, neural compression, JSON
on hot paths, custom congestion control, sender-configurable recipient
count in the UI (open links by default), any plaintext metadata reaching
the Worker.
