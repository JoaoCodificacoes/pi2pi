// π2π Worker — signaling + room creation only. No file data passes here.

import { RoomDO } from './room';
import { BudgetDO } from './budget';
import { LimitsDO } from './limits';
import { mintTurnCredentials } from './turn';
import { verifyDiscordSignature, piCommandResponse, type Interaction } from './discord';
export { RoomDO, BudgetDO, LimitsDO };

interface Env {
  ROOM: DurableObjectNamespace;
  BUDGET: DurableObjectNamespace;
  LIMITS: DurableObjectNamespace;
  MAX_ROOMS_PER_HOUR_IP: string;
  MAX_ROOMS_PER_DAY_IP: string;
  TURNSTILE_SECRET_KEY: string; // empty = Turnstile disabled (dev)
  CF_ACCOUNT_ID: string; // empty = Cloudflare Calls TURN disabled (free default)
  CF_CALLS_APP_ID: string;
  CF_API_TOKEN: string;
  DISCORD_PUBLIC_KEY: string; // empty = bot disabled
  DISCORD_APPLICATION_ID: string;
  PUBLIC_ORIGIN: string; // e.g. https://pi2pi.app — used in bot reply links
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

      // 1. durable per-IP rate limit (LimitsDO)
      const limitsId = env.LIMITS.idFromName(ip);
      const limits = await env.LIMITS.get(limitsId).fetch('https://limits/check-room', { method: 'POST' });
      if (!limits.ok) {
        return new Response(limits.body, {
          status: limits.status,
          headers: { ...cors, 'Content-Type': 'application/json', 'Retry-After': limits.headers.get('Retry-After') ?? '3600' },
        });
      }

      // 2. Turnstile human check (when configured — set TURNSTILE_SECRET_KEY
      //    in the dashboard/vars to enable; dev runs without it)
      if (env.TURNSTILE_SECRET_KEY) {
        const token = request.headers.get('x-turnstile-token') ?? '';
        const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
        });
        const { success } = (await verify.json()) as { success: boolean };
        if (!success) {
          return new Response(JSON.stringify({ error: 'turnstile-failed' }), {
            status: 403,
            headers: { ...cors, 'Content-Type': 'application/json' },
          });
        }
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

    // ---- POST /budget/reserve — pre-reserve TURN bytes (used by the
    // TURN credential minting path in M6; the kill-switch that guarantees
    // no TURN overage billing) ----
    if (url.pathname === '/budget/reserve' && request.method === 'POST') {
      const id = env.BUDGET.idFromName('global');
      const resp = await env.BUDGET.get(id).fetch(new Request('https://budget/reserve', {
        method: 'POST',
        body: await request.text(),
        headers: { 'Content-Type': 'application/json' },
      }));
      return new Response(resp.body, { status: resp.status, headers: { ...cors, 'Content-Type': 'application/json' } });
    }

    // ---- GET /budget/status — global TURN kill-switch state ----
    if (url.pathname === '/budget/status') {
      const id = env.BUDGET.idFromName('global');
      const resp = await env.BUDGET.get(id).fetch('https://budget/status');
      return new Response(resp.body, { headers: { ...cors, 'Content-Type': 'application/json' } });
    }

    // ---- POST /interactions — Discord bot (M7). The bot is a link
    // dispenser only: rooms are limited per Discord user id through the
    // same LimitsDO walls, and files never touch Discord or this Worker. ----
    if (url.pathname === '/interactions' && request.method === 'POST') {
      if (!env.DISCORD_PUBLIC_KEY) {
        return new Response(JSON.stringify({ error: 'bot-not-configured' }), { status: 501 });
      }
      const timestamp = request.headers.get('X-Signature-Timestamp') ?? '';
      const signature = request.headers.get('X-Signature-Ed25519') ?? '';
      const body = await request.text();
      const valid = await verifyDiscordSignature(env.DISCORD_PUBLIC_KEY, timestamp, signature, body);
      if (!valid) return new Response('invalid signature', { status: 401 });

      const interaction = JSON.parse(body) as Interaction;
      if (interaction.type === 1) {
        return Response.json({ type: 1 }); // PING -> PONG
      }
      if (interaction.type === 2 && interaction.data?.name === 'pi') {
        const userId = interaction.user?.id ?? interaction.member?.user?.id ?? 'unknown';
        // rate-limit per Discord user (not IP) through the same LimitsDO
        const limitsId = env.LIMITS.idFromName('discord:' + userId);
        const limits = await env.LIMITS.get(limitsId).fetch('https://limits/check-room', { method: 'POST' });
        if (!limits.ok) {
          return Response.json({
            type: 4,
            data: {
              flags: 64,
              content: '⏳ Rate limit reached — try again later. (Free tier walls.)',
            },
          });
        }
        const roomCode = newRoomCode();
        const id = env.ROOM.idFromName(roomCode);
        await env.ROOM.get(id).fetch(`https://room/${roomCode}/touch`);
        return Response.json(piCommandResponse(env.PUBLIC_ORIGIN || url.origin, roomCode));
      }
      return Response.json({ type: 5 }); // unknown command -> deferred no-op
    }

    // ---- GET /turn-credentials?bytes=N — mint TURN creds behind the
    // budget kill-switch (PLAN §5). Answer with turn:false when TURN is not
    // configured — clients then run STUN-only direct connections. ----
    if (url.pathname === '/turn-credentials') {
      const bytes = parseInt(url.searchParams.get('bytes') ?? '0', 10) || 0;
      const result = await mintTurnCredentials(
        {
          CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
          CF_CALLS_APP_ID: env.CF_CALLS_APP_ID,
          CF_API_TOKEN: env.CF_API_TOKEN,
        },
        env.BUDGET,
        bytes
      );
      return new Response(JSON.stringify(result), {
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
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
