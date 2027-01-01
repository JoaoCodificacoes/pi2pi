// π2π M6 diagnostics — classify the live connection from getStats().
// Cheap heuristics (the "stall diagnostics classifier" from the plan);
// answers the #1 support question: why is my transfer slow?

export type ConnType = 'direct' | 'relay' | 'unknown';

/** Walk the selected candidate pair to classify the path. */
export async function connectionType(pc: RTCPeerConnection): Promise<ConnType> {
  const stats = await pc.getStats();
  let selected: string | null = null;
  const candidates = new Map<string, any>();
  stats.forEach((report: any) => {
    if (report.type === 'candidate-pair' && report.state === 'succeeded' && (report.nominated || report.selected)) {
      selected = report.id ?? selected;
    }
    if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
      candidates.set(report.id, report);
    }
  });
  if (!selected) return 'unknown';
  let pair: any = null;
  stats.forEach((r: any) => {
    if (r.id === selected) pair = r;
  });
  if (!pair) return 'unknown';
  const local = candidates.get(pair.localCandidateId);
  const remote = candidates.get(pair.remoteCandidateId);
  if (!local || !remote) return 'unknown';
  // relay on either side = TURN path (billed traffic on the Cloudflare side)
  if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'relay';
  if (local.candidateType && remote.candidateType) return 'direct';
  return 'unknown';
}

export interface Health {
  connType: ConnType;
  hint: string;
}

/** One-shot health probe during transfer. */
export async function probeHealth(pc: RTCPeerConnection): Promise<Health> {
  const connType = await connectionType(pc);
  if (connType === 'relay') {
    return {
      connType,
      hint: 'relayed via TURN — capped at 10 GB/transfer by the billing walls',
    };
  }
  if (connType === 'direct') return { connType, hint: 'direct π→π — unlimited, free' };
  return { connType, hint: 'waiting for the connection to settle…' };
}
