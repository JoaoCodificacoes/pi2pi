// π2π RoomDO — WebSocket hibernation signaling room.
// Relays SDP/ICE between one sender and one receiver (M1). File bytes NEVER
// pass through here; the DO sleeps between messages (hibernation API) so idle
// rooms cost ~nothing. Rooms die after ROOM_TTL_SECONDS (M3 adds the GC).

import { DurableObjectState } from '@cloudflare/workers-types';

const TTL_MS = 86400_000; // 24h

type Role = 'sender' | 'receiver';

interface SignalMessage {
  kind: string;
  from?: Role;
  ridx?: number; // receiver slot index (multi-π rooms, M8)
  [key: string]: unknown;
}

const MAX_RECEIVERS = 16; // per room; env-tunable later

export class RoomDO {
  private sender: WebSocket | null = null;
  private receivers = new Map<number, WebSocket>(); // ridx -> ws
  private nextRidx = 1;
  private alarmSet = false;

  constructor(private state: DurableObjectState, private env: Record<string, string>) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/ws') && request.headers.get('Upgrade') === 'websocket') {
      return this.handleWs(request);
    }
    // /touch: materialize the room (set the TTL alarm) without opening a socket
    if (url.pathname.endsWith('/touch')) {
      await this.state.storage.setAlarm(Date.now() + TTL_MS);
      this.alarmSet = true;
      return new Response('ok');
    }
    return new Response('not found', { status: 404 });
  }

  private async handleWs(request: Request): Promise<Response> {
    if (!this.alarmSet) {
      await this.state.storage.setAlarm(Date.now() + TTL_MS);
      this.alarmSet = true;
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    // one sender, up to MAX_RECEIVERS catchers (M8 fan-out). Sockets keep
    // their slot in the attachment so relays survive hibernation.
    let role: Role;
    let ridx = 0;
    if (!this.sender) {
      role = 'sender';
    } else {
      if (this.receivers.size >= MAX_RECEIVERS) return new Response('room full', { status: 403 });
      role = 'receiver';
      ridx = this.nextRidx++;
    }

    this.state.acceptWebSocket(server);
    if (role === 'sender') {
      this.sender = server;
      server.serializeAttachment({ role });
    } else {
      this.receivers.set(ridx, server);
      server.serializeAttachment({ role, ridx });
    }

    const hello: SignalMessage = { kind: 'hello-role', role, ridx };
    server.send(JSON.stringify(hello));

    if (role === 'sender') {
      // late sender: announce every receiver already waiting in the room
      for (const [existingRidx] of this.receivers) {
        server.send(JSON.stringify({ kind: 'peer-joined', ridx: existingRidx } satisfies SignalMessage));
      }
    } else {
      if (this.sender) {
        // THE critical path: tell the sender a π just joined so it creates
        // the per-receiver RTCPeerConnection and sends the offer
        this.sender.send(JSON.stringify({ kind: 'peer-joined', ridx } satisfies SignalMessage));
      } else {
        // nobody armed this room — tell the receiver instead of hanging
        server.send(JSON.stringify({ kind: 'error', message: 'sender-not-online' } satisfies SignalMessage));
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return; // binary must never come here
    let msg: SignalMessage;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }

    const att = ws.deserializeAttachment() as { role?: Role; ridx?: number };
    const role = att?.role ?? 'sender';
    const ridx = att?.ridx ?? 0;

    if (msg.kind !== 'sdp' && msg.kind !== 'ice') return;

    if (role === 'sender') {
      // sender -> specific receiver (or broadcast when untagged)
      const out = JSON.stringify({ ...msg, from: 'sender' });
      const targetRidx = (msg as { to?: number }).to;
      if (typeof targetRidx === 'number' && this.receivers.has(targetRidx)) {
        this.receivers.get(targetRidx)!.send(out);
      } else {
        for (const r of this.receivers.values()) {
          try { r.send(out); } catch { /* gone */ }
        }
      }
    } else if (this.sender) {
      // receiver -> sender only, tagged with its slot so the sender can
      // pair SDP answers / ICE candidates with the right RTCPeerConnection
      this.sender.send(JSON.stringify({ ...msg, from: 'receiver', ridx }));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as { role?: Role; ridx?: number };
    const role = att?.role ?? 'sender';
    if (role === 'sender') {
      this.sender = null;
      for (const r of this.receivers.values()) {
        try { r.send(JSON.stringify({ kind: 'peer-left' } satisfies SignalMessage)); } catch { /* gone */ }
      }
    } else {
      this.receivers.delete(att?.ridx ?? 0);
      if (this.sender) {
        try { this.sender.send(JSON.stringify({ kind: 'peer-left', ridx: att?.ridx } satisfies SignalMessage)); } catch { /* gone */ }
      }
    }
    // NOTE: an empty room still lives until its 24h TTL — join-anytime
    // semantics mean the sender may reconnect or a new π may arrive.
  }

  async webSocketError(_ws: WebSocket): Promise<void> {
    /* close handler cleans up */
  }

  async alarm(): Promise<void> {
    // TTL: close lingering sockets and delete all room storage (M3).
    // After this the DO is evictable and the room code is dead — leaving
    // nothing behind, per the zero-storage design.
    const all = [this.sender, ...this.receivers.values()];
    for (const ws of all) {
      try {
        ws?.close(1000, 'expired');
      } catch {
        /* already closed */
      }
    }
    this.sender = null;
    this.receivers.clear();
    await this.state.storage.deleteAll();
  }
}
