# π2π — Build Plan

**π2π — files, pi to pi. No servers in between.**

P2P file transfer: 50 GB+, $0/month, zero storage, zero billing risk. Original
contribution: **the link as a self-verifying, forward-secure, self-expiring
capability object** (Merkle root + key ratchet + macaroon caveats), riding a
WebRTC re-expression of BitTorrent semantics over a content-defined chunk
ledger, at zero marginal cost.

## 1. Core flow

1. Sender drops file(s) → presses send → link armed instantly:
   `https://pi2pi.app/r/<room>#k=<seed>&m=<merkleRoot>` (open link by default,
   caveats optional and never asked for in the UI).
2. Share anywhere (web, QR, Discord bot).
3. Recipients open whenever; data starts the moment a π joins; the sender's
   tab moves zero bytes until then.
4. File streams direct browser-to-browser; early finishers seed later joiners
   (sender uploads ≈ 1× file size regardless of recipient count).
5. Sender is free to leave once ≥1 peer holds 100%; rooms expire after 24h,
   leaving nothing behind.

## 2. The capability link

The URL fragment carries everything; recipients need no server to verify or
enforce it:

| Fragment part | Loaned from | What it does |
|---|---|---|
| `k=<seed>` | Signal hash ratchet | Per-chunk key derivation `K_i = H(K_{i-1})`; seizing any chunk's key exposes nothing else |
| `m=<merkleRoot>` | Bitcoin SPV | Every chunk verified against a 32-byte root held by the receiver — a tampered file is cryptographically impossible to serve |
| `c=<caveatSig>` (optional) | Macaroons | Expiry / max-catches caveats, HMAC'd, enforced by recipients, no server needed |

Default link omits `c` entirely (open catch count, 24h expiry always on via
room TTL). Caveats live behind a collapsed "advanced" panel for the 1% who
want them; the protocol carries them from day one so adding the panel later
touches zero wire surface.

## 3. Architecture

```
apps/web          React + Vite (Cloudflare Pages — free)
apps/worker       Worker + Durable Objects (free tier)
packages/protocol SPEC.md + shared types (this is the contract)
docs/PLAN.md      this document
```

```
React SPA (Pages)
   │  signaling only (~KB JSON; never file bytes)
   ▼
Worker + DOs
   ├── RoomDO    WebSocket hibernation pairing, SDP/ICE relay,
   │             IP rate-limit counters, TURN credential minting
   ├── BudgetDO  singleton; global TURN byte kill-switch (900 GB/month)
   └── /interactions  Discord bot route (Ed25519-verified)
   │  data plane never touches Cloudflare
   ▼
RTCPeerConnection × N peers
   ├── ch0 control   unordered+reliable (HELLO, LEDGER, REQUEST, HAVE)
   ├── ch1..N data   ordered+reliable, chunk-striped
   └── chN+1 ack     unordered+reliable (bitmap deltas; no HoL blocking)
   STUN (free) → TURN fallback (Cloudflare Calls, capped)
```

Client pipeline (streaming, zero buffering):

```
sniff entropy per file → { STORE | zstd-3 WASM } → CDC 4 MB chunks
(content-addressed, SHA-256) → AES-GCM per chunk (ratcheted keys,
compress-before-encrypt) → adaptive-size chunks over parallel channels
(bufferedAmount backpressure) → receiver: decrypt → verify GCM tag +
Merkle path → write at offset (File System Access API) → ACK bitmap →
streaming zip container → one file saved that every OS opens.
```

## 4. Wire protocol summary

- Binary frames only on hot paths: `[u8 ver][u8 type][u16 len][payload]`.
- **Ledger is the spine**: zip directory + piece map + resume state + dedupe
  table in one content-addressed structure; file names/sizes encrypted.
- Handshake: HELLO (caps) → LEDGER → LEDGER_ACK → READY → scheduling;
  receiver shows real progress at t=0.
- Receiver REQUEST window bounds receiver memory for any file size.
- Scheduling: preview-first (first ~3 MB of media files first so recipients
  can watch while it streams) + rarest-first in swarms; bandit-tuned chunk
  size / channel count (online learning during the transfer).
- Resume: reconnect → bitmap → gaps only (O(1) restart); ICE-restart
  survives network changes (WiFi → hotspot).
- Delta resync: updated file → only changed CDC chunks re-send.
- Explicitly rejected: brotli, FEC on v1, neural compression, JSON on hot
  paths, custom congestion control, compress-after-encrypt, server-side
  content AI (architecturally impossible — and a marketing line).

Full byte layouts: [`packages/protocol/SPEC.md`](../packages/protocol/SPEC.md).

## 5. Billing walls

1. No payment method on the Cloudflare account — cannot be billed, period.
2. BudgetDO: 900 GB/month global TURN budget, pre-reserved per transfer; at
   cap → direct connections only. Resets monthly.
3. Per-IP limits (DO counters on `CF-Connecting-IP`): 5 rooms/h, 20/day,
   2 concurrent rooms, 10 GB max via TURN per transfer, 50 GB TURN/day/IP;
   429 + `Retry-After`, 24h block for repeat offenders.
4. Turnstile on room create + join; 12+ char CSPRNG room codes; ephemeral
   5-minute TURN credentials, minted only after both peers verified present.
5. All limits live in Worker env vars → the future paid tier is a numbers
   change, not a refactor.

Failure mode is degradation (TURN relay disabled), never a bill.

## 6. AI (the honest kind)

| Idea | Verdict | Milestone |
|---|---|---|
| Bandit chunk/channel tuning (online learning) | ✅ real, cheap | M2 |
| Stall diagnostics classifier over getStats() | ✅ real | M6 |
| Delta-resync change prediction | ✅ sneaky-good | M9 |
| NL commands in Discord bot | ✅ user-facing magic | M7 |
| Receiver file-preview card (on-device) | ✅ nice-to-have | M9 |
| Server-side content AI | ❌ impossible by design | never |
| Neural compression | ❌ 1000× slower, kills streaming | never |

## 7. Milestones

| # | Deliverable | Effort |
|---|---|---|
| M0 | PLAN.md + protocol SPEC.md (this PR) | ½ d |
| M1 | Scaffolds, RoomDO WS hibernation, hardcoded 1-channel transfer, progress both sides | ½–1 d |
| M2 | 50 GB core: parallel channels, bandit scheduler, CDC ledger, Merkle/ratchet links, FSA streaming writes, bitmap resume | 1–2 d |
| M3 | 24h TTL + GC, tab-close warnings, QR/copy UX (open links, no count UX) | 1 d |
| M4 | Billing walls: BudgetDO, per-IP limits, Turnstile, env-var config | ½–1 d |
| M5 | Compression: entropy sniffer, zstd-WASM, streaming zip, preview-first | 1 d |
| M6 | Cloudflare Calls TURN fallback + diagnostics classifier | 1 d |
| M7 | Discord bot: /pi, Ed25519, live status, NL commands | 1 d |
| M8 | Swarm: multi-peer rooms, gossip HAVE, rarest-first, swarm-health UX | 2–3 d |
| M9 | Delta resync + prediction; receiver preview card | 1 d |
| v2 research | RaptorQ fountain-coded broadcast (1× sender upload, unconditionally) | flagged |

## 8. Cost audit (steady state)

Pages $0 · Worker/DO signaling within free limits · STUN free · TURN capped
at 900 GB/month by kill-switch · R2 $0 (unused) · bot = one extra route.
Worst case: TURN relay disabled by the kill-switch — never a bill.
