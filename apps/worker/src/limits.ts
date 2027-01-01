// π2pi LimitsDO — durable per-IP rate limiting (PLAN §5).
// One DO instance per IP (idFromName(ip)). Sliding windows in DO storage
// survive isolates — unlike the M1 in-memory Map which reset per isolate.

export interface IpState {
  roomsHour: number;
  roomsHourTs: number;
  roomsDay: number;
  roomsDayTs: number;
  violations: number;
  blockedUntil: number;
}

export interface LimitsConfig {
  maxRoomsPerHour: number;
  maxRoomsPerDay: number;
  maxConcurrentRooms: number;
}

export class LimitsDO {
  constructor(
    private state: DurableObjectState,
    private env: Record<string, string>
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/check-room' && request.method === 'POST') {
      return this.checkRoom();
    }
    return new Response('not found', { status: 404 });
  }

  private async checkRoom(): Promise<Response> {
    const now = Date.now();
    const maxHour = parseInt(this.env.MAX_ROOMS_PER_HOUR_IP ?? '5', 10);
    const maxDay = parseInt(this.env.MAX_ROOMS_PER_DAY_IP ?? '20', 10);
    const s = (await this.state.storage.get<IpState>('v2')) ?? {
      roomsHour: 0,
      roomsHourTs: now,
      roomsDay: 0,
      roomsDayTs: now,
      violations: 0,
      blockedUntil: 0,
    };

    // block list: repeat offenders get 24h off
    if (s.blockedUntil > now) {
      return this.deny(429, `blocked until ${s.blockedUntil}`);
    }

    if (now - s.roomsHourTs > 3600_000) {
      s.roomsHour = 0;
      s.roomsHourTs = now;
    }
    if (now - s.roomsDayTs > 86400_000) {
      s.roomsDay = 0;
      s.roomsDayTs = now;
    }

    if (s.roomsHour >= maxHour || s.roomsDay >= maxDay) {
      s.violations++;
      // only sustained abuse (10+ denied attempts) escalates to a 24h block
      if (s.violations >= 10) s.blockedUntil = now + 86400_000;
      await this.state.storage.put('v2', s);
      return this.deny(429, 'rate-limited', Math.max(3600 - Math.floor((now - s.roomsHourTs) / 1000), 60));
    }

    s.roomsHour++;
    s.roomsDay++;
    await this.state.storage.put('v2', s);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private deny(status: number, reason: string, retryAfter = 3600): Response {
    return new Response(JSON.stringify({ ok: false, reason }), {
      status,
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) },
    });
  }
}
