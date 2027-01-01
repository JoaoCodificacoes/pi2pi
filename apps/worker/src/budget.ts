// π2pi BudgetDO — the global TURN byte kill-switch (PLAN §5).
// One singleton instance. Every TURN-relayed transfer pre-reserves its full
// size against the monthly budget BEFORE credentials are minted; at the cap
// the Worker stops issuing TURN credentials entirely — direct connections
// still work (free), relayed ones are refused. Under-counting is impossible:
// we reserve the full file size, never the measured actual.

interface BudgetState {
  month: string; // YYYY-MM
  usedBytes: number;
}

export class BudgetDO {
  constructor(
    private state: DurableObjectState,
    private env: Record<string, string>
  ) {}

  private monthKey(): string {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cap = parseInt(this.env.GLOBAL_TURN_BUDGET_BYTES ?? '966367641600', 10);
    const state = (await this.state.storage.get<BudgetState>('budget')) ?? {
      month: this.monthKey(),
      usedBytes: 0,
    };
    if (state.month !== this.monthKey()) {
      state.month = this.monthKey(); // reset on the 1st (UTC)
      state.usedBytes = 0;
    }

    // POST /reserve { bytes } — pre-reserve for a TURN-relayed transfer
    if (url.pathname === '/reserve' && request.method === 'POST') {
      const { bytes } = (await request.json()) as { bytes: number };
      if (!Number.isFinite(bytes) || bytes < 0) {
        return new Response(JSON.stringify({ ok: false, reason: 'bad-bytes' }), { status: 400 });
      }
      if (state.usedBytes + bytes > cap) {
        return new Response(JSON.stringify({ ok: false, reason: 'budget-exhausted', used: state.usedBytes, cap }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      state.usedBytes += bytes;
      await this.state.storage.put('budget', state);
      return new Response(JSON.stringify({ ok: true, used: state.usedBytes, cap }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // GET /status
    return new Response(JSON.stringify({ used: state.usedBytes, cap }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
