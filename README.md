# π2π

**files, pi to pi — no servers in between.**

P2P file transfer: drop a file, arm a link, friends open it whenever, and the
bytes stream directly browser-to-browser over WebRTC. No storage, no upload
destination, no egress bill — the file only ever exists on the sender's disk
and the receivers' disks.

- Plan: [`docs/PLAN.md`](docs/PLAN.md)
- Wire protocol spec: [`packages/protocol/SPEC.md`](packages/protocol/SPEC.md)

## Layout

```
apps/web/       React + Vite frontend (sender + receiver UI, transfer engine)
apps/worker/    Cloudflare Worker + RoomDO (signaling only — never file bytes)
packages/protocol/  shared frame codec + protocol types
```

## Dev (M1)

```bash
# terminal 1: worker (signaling + rooms)
cd apps/worker && npm install && npx wrangler dev

# terminal 2: web
cd apps/web && npm install && npm run dev
```

Open http://localhost:5173 in one browser (sender: drop a file, arm the
link), open the link in a second browser (receiver). Small files in M1 —
the 50 GB pipeline (parallel channels, streaming disk writes, resume)
lands in M2.
