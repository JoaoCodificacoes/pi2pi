// π2π M6 — Cloudflare Calls TURN credential minting.
//
// TURN is only minted on demand, per transfer, AFTER the transfer's full
// size is pre-reserved against the BudgetDO global kill-switch (PLAN §5):
// no reserve → no credentials → direct connections only. With no Cloudflare
// credentials configured (the default free/dev setup), the Worker answers
// { turn: false } and clients run STUN-only — never a surprise bill.

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface TurnResponse {
  turn: boolean;
  reason?: string;
  iceServers?: IceServer[];
}

export async function mintTurnCredentials(
  env: Record<string, string>,
  budget: DurableObjectNamespace,
  transferBytes: number
): Promise<TurnResponse> {
  // 1. kill-switch: pre-reserve the full transfer size (worst case: fully
  //    relayed). Reserve fails -> no TURN, direct-only.
  const budgetId = budget.idFromName('global');
  const reserve = await budget.get(budgetId).fetch('https://budget/reserve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bytes: transferBytes }),
  });
  if (!reserve.ok) {
    const { reason } = (await reserve.json()) as { reason: string };
    return { turn: false, reason: 'budget-exhausted' === reason ? 'turn-budget-exhausted' : 'budget-error' };
  }

  // 2. mint short-lived credentials from Cloudflare Calls (only when the
  //    account has opted in by configuring the env vars)
  const { CF_ACCOUNT_ID, CF_CALLS_APP_ID, CF_API_TOKEN } = env;
  if (!CF_ACCOUNT_ID || !CF_CALLS_APP_ID || !CF_API_TOKEN) {
    return { turn: false, reason: 'turn-not-configured' };
  }

  try {
    const resp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/calls/turn_app/${CF_CALLS_APP_ID}/credentials/generate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${CF_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 300 }), // 5-minute ephemeral creds (PLAN §5)
      }
    );
    const data = (await resp.json()) as { success: boolean; result?: { iceServers?: IceServer[] } };
    if (!data.success || !data.result?.iceServers) {
      return { turn: false, reason: 'turn-mint-failed' };
    }
    return { turn: true, iceServers: data.result.iceServers };
  } catch {
    return { turn: false, reason: 'turn-mint-error' };
  }
}
