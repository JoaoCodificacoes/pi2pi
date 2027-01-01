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
  [key: string]: unknown;
}

export class RoomDO {
  private sockets = new Map<Role, WebSocket>();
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

    // first connected socket is the sender, second the receiver (M1: 1:1)
    let role: Role;
    if (!this.sockets.has('sender')) role = 'sender';
    else if (!this.sockets.has('receiver')) role = 'receiver';
    else return new Response('room full', { status: 403 });

    this.state.acceptWebSocket(server);
    this.sockets.set(role, server);
    server.serializeAttachment({ role });

    const hello: SignalMessage = { kind: 'hello-role', role };
    server.send(JSON.stringify(hello));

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

    const role = this.roleOf(ws);
    // relay control messages to the other peer, stamping true origin
    const other: Role = role === 'sender' ? 'receiver' : 'sender';
    const target = this.sockets.get(other);
    if (!target) return;

    const out: SignalMessage = { ...msg, from: role };
    if (msg.kind === 'sdp' || msg.kind === 'ice') {
      target.send(JSON.stringify(out));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const role = this.roleOf(ws);
    this.sockets.delete(role);
    const other = this.sockets.get(role === 'sender' ? 'receiver' : 'sender');
    if (other) {
      try {
        other.send(JSON.stringify({ kind: 'peer-left' } satisfies SignalMessage));
      } catch {
        /* peer gone */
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
    for (const ws of this.sockets.values()) {
      try {
        ws.close(1000, 'expired');
      } catch {
        /* already closed */
      }
    }
    this.sockets.clear();
    await this.state.storage.deleteAll();
  }

  private roleOf(ws: WebSocket): Role {
    const att = ws.deserializeAttachment() as { role?: Role } | undefined;
    return att?.role ?? 'sender';
  }
}
