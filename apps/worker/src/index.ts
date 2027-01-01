// π2π Worker — signaling + room creation only. No file data passes here.

import { RoomDO } from './room';
export { RoomDO };

interface Env {
  ROOM: DurableObjectNamespace;
  MAX_ROOMS_PER_HOUR_IP: string;
  MAX_ROOMS_PER_DAY_IP: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // CORS for local dev / Pages deployment on a different origin
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    // ---- POST /rooms — create a room, returns { roomCode } ----
    if (url.pathname === '/rooms' && request.method === 'POST') {
      const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
      if (!(await checkRoomLimits(env, ip))) {
        return new Response(JSON.stringify({ error: 'rate-limited' }), {
          status: 429,
          headers: { ...cors, 'Content-Type': 'application/json', 'Retry-After': '3600' },
        });
      }
      const roomCode = newRoomCode();
      const id = env.ROOM.idFromName(roomCode);
      await env.ROOM.get(id).fetch(`https://room/${roomCode}/touch`);
      return new Response(JSON.stringify({ roomCode }), {
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    // ---- GET /r/<roomCode>[/...] — forward into the room's DO (ws + touch) ----
    const match = url.pathname.match(/^\/r\/([A-Za-z0-9]{6,64})(?:\/|$)/);
    if (match) {
      const id = env.ROOM.idFromName(match[1]);
      return env.ROOM.get(id).fetch(request);
    }

    // ---- GET /health ----
    if (url.pathname === '/health') return new Response('ok');

    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// 12 chars base62 CSPRNG (~71 bits)
function newRoomCode(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % 62]).join('');
}

// M4 moves this into per-IP DO counters; simple in-memory guard for M1.
const ipHits = new Map<string, { hour: number; hourTs: number; day: number; dayTs: number }>();
async function checkRoomLimits(env: Env, ip: string): Promise<boolean> {
  const now = Date.now();
  const rec = ipHits.get(ip) ?? { hour: 0, hourTs: now, day: 0, dayTs: now };
  if (now - rec.hourTs > 3600_000) {
    rec.hour = 0;
    rec.hourTs = now;
  }
  if (now - rec.dayTs > 86400_000) {
    rec.day = 0;
    rec.dayTs = now;
  }
  const maxHour = parseInt(env.MAX_ROOMS_PER_HOUR_IP, 10) || 5;
  const maxDay = parseInt(env.MAX_ROOMS_PER_DAY_IP, 10) || 20;
  if (rec.hour >= maxHour || rec.day >= maxDay) return false;
  rec.hour++;
  rec.day++;
  ipHits.set(ip, rec);
  return true;
}
