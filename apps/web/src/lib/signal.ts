// Room signaling client — WebSocket to the RoomDO. JSON only, tiny.
// File bytes never touch this path.

import type { SignalMessage } from '../../../../packages/protocol/src/index';

export type Role = 'sender' | 'receiver';

export class RoomConnection {
  ws: WebSocket;
  role!: Role;
  private handlers = new Set<(msg: SignalMessage) => void>();
  private early: SignalMessage[] = []; // messages before first handler attaches

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  static connect(roomCode: string): Promise<RoomConnection> {
    const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${wsProto}://${location.host}/r/${roomCode}/ws`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const rc = new RoomConnection(ws);
      ws.onopen = () => resolve(rc);
      ws.onerror = () => reject(new Error('room connection failed'));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data as string) as SignalMessage;
        if (msg.kind === 'hello-role') rc.role = msg.role;
        if (rc.handlers.size === 0 && rc.early.length < 50) {
          rc.early.push(msg); // e.g. the offer racing rc.on() registration
          return;
        }
        rc.handlers.forEach((h) => h(msg));
      };
      ws.onclose = () => rc.handlers.forEach((h) => h({ kind: 'peer-left' }));
    });
  }

  on(handler: (msg: SignalMessage) => void): void {
    this.handlers.add(handler);
    // flush anything that arrived before we were listening
    const queued = this.early;
    this.early = [];
    for (const msg of queued) handler(msg);
  }

  send(msg: SignalMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  close(): void {
    this.ws.close();
  }
}

export async function createRoom(): Promise<string> {
  const res = await fetch('/rooms', { method: 'POST' });
  if (!res.ok) throw new Error(`room creation failed (${res.status})`);
  const { roomCode } = (await res.json()) as { roomCode: string };
  return roomCode;
}
