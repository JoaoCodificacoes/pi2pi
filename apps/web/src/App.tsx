import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { RoomConnection, createRoom } from './lib/signal';
import { Receiver, Sender, armTransfer, type Progress } from './lib/transfer';
import { buildLink, parseLinkFragment, b64uDecode } from './lib/crypto';
import { probeHealth, type Health } from './lib/diag';
import { decodeFrame, FrameType } from '../../../packages/protocol/src/index';

type Phase =
  | 'idle'
  | 'preparing' // sender: chunking + hashing
  | 'armed' // sender: link ready, zero bytes moving
  | 'connecting'
  | 'waiting-gesture' // receiver: needs the "Catch" click (save picker is gesture-gated)
  | 'transferring'
  | 'done'
  | 'error';

const CHANNELS = 5; // id 0 = control, ids 1..4 = data (SPEC §1)
export const BUILD_ID = 'v8';

const STUN: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

/** STUN + (budget-gated, lazily-minted) TURN. TURN absent by default —
 *  the Worker refuses to mint unless the reserve clears the kill-switch. */
async function buildIce(bytes: number): Promise<RTCConfiguration> {
  try {
    const r = await fetch(`/turn-credentials?bytes=${bytes}`);
    const t = (await r.json()) as { turn: boolean; iceServers?: RTCIceServer[] };
    if (t.turn && t.iceServers?.length) {
      return { iceServers: [...STUN, ...t.iceServers] };
    }
  } catch {
    /* STUN-only is fine */
  }
  return { iceServers: STUN };
}

function fmt(n: number): string {
  if (n > 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + ' GB';
  if (n > 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  return (n / 1024).toFixed(0) + ' KB';
}

export function App() {
  const path = location.pathname;
  const receiveMatch = path.match(/^\/r\/([A-Za-z0-9]{6,64})$/);
  // /r/<code> WITH a key fragment = receiver; WITHOUT = the sender side of
  // a bot-dispensed room (open link -> drop file here -> link gains #k=&m=)
  if (receiveMatch && parseLinkFragment()) return <ReceiverView roomCode={receiveMatch[1]} />;
  return <SenderView presetRoomCode={receiveMatch?.[1]} />;
}

// ---------------- sender ----------------

function SenderView({ presetRoomCode }: { presetRoomCode?: string }) {
  const [files, setFiles] = useState<File[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const usedPresetRef = useRef(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [link, setLink] = useState('');
  const [progress, setProgress] = useState<Progress>({ sent: 0, total: 0 });
  const [error, setError] = useState('');
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  const [peerCount, setPeerCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);

  // M3: warn before abandoning an armed/live transfer (zero-storage means
  // closing the tab kills the source — recipients lose the file)
  useEffect(() => {
    const active = phase === 'armed' || phase === 'transferring';
    const handler = (e: BeforeUnloadEvent) => {
      if (active) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    if (active) window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [phase]);

  useEffect(() => {
    if (link) void QRCode.toDataURL(link, { width: 220, margin: 1, color: { dark: '#e8eaf0', light: '#0b0d12' } }).then(setQr);
  }, [link]);

  // walk a dropped directory entry, collecting files with full relative paths
  async function walkEntry(entry: any, prefix: string, out: File[]): Promise<void> {
    if (entry.isFile) {
      const file: File = await new Promise((res, rej) => entry.file(res, rej));
      const named = new File([file], prefix + file.name, { type: file.type });
      out.push(named);
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch: any[] = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (batch.length === 0) break;
        for (const child of batch) await walkEntry(child, prefix + entry.name + '/', out);
      }
    }
  }

  /** Collect dropped items: folders are walked recursively, files keep names. */
  async function collectDropped(items: DataTransferItemList): Promise<File[]> {
    const out: File[] = [];
    const entries: any[] = [];
    for (const item of Array.from(items)) {
      const entry = (item as any).webkitGetAsEntry?.();
      if (entry) entries.push(entry);
      else if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) out.push(f);
      }
    }
    for (const entry of entries) {
      if (entry.isFile) {
        await walkEntry(entry, '', out);
      } else {
        const reader = entry.createReader();
        for (;;) {
          const batch: any[] = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (batch.length === 0) break;
          for (const child of batch) await walkEntry(child, entry.name + '/', out);
        }
      }
    }
    return out;
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // clipboard API blocked/unavailable: legacy fallback
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } catch {
        /* last resort: user selects the text below */
      }
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function addFiles(incoming: File[]) {
    if (incoming.length === 0) return;
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => f.name + ':' + f.size));
      return [...prev, ...incoming.filter((f) => !seen.has(f.name + ':' + f.size))];
    });
  }

  async function arm() {
    if (files.length === 0) return;
    setPhase('preparing');
    try {
      let roomCode: string;
      try {
        roomCode =
          presetRoomCode && !usedPresetRef.current
            ? (usedPresetRef.current = true, presetRoomCode)
            : await createRoom();
      } catch {
        setError('Room creation refused — you hit the free-tier rate limit (30 rooms/hour). Wait a bit and try again.');
        setPhase('error');
        return;
      }
      const armed = await armTransfer(files); // CDC chunks + hashes + merkle root
      setLink(buildLink(location.origin, roomCode, armed.seed, armed.merkleRoot));
      setPhase('armed');

      const rc = await RoomConnection.connect(roomCode);
      const ice = await buildIce(armed.ledger.totalSize);

      // M8 fan-out: one RTCPeerConnection + Sender per receiver slot (ridx).
      // Every π that opens the link gets its own session; the sender's
      // upload is split across active sessions until they finish.
      const sessions = new Map<number, { pc: RTCPeerConnection; sender: Sender; done: boolean }>();
      const sessionProgress = new Map<number, Progress>();

      const aggregate = () => {
        const active = [...sessions.values()].filter((s) => !s.done);
        if (active.length === 0) return;
        const ps = [...sessionProgress.values()];
        setProgress({
          sent: Math.round(ps.reduce((a, p) => a + p.sent, 0) / ps.length),
          total: armed.ledger.totalSize,
        });
      };

      const ensureSession = async (ridx: number) => {
        if (sessions.has(ridx)) return sessions.get(ridx)!;
        const pc = new RTCPeerConnection(ice);
        const sender = new Sender(armed.seed);
        const channels = sender.attach(pc, CHANNELS, 512 * 1024);
        const control = channels[0];
        channels.forEach((c) => (c.binaryType = 'arraybuffer'));

        pc.onicecandidate = (e) => {
          if (e.candidate)
            rc.send({ kind: 'ice', from: 'sender', to: ridx, candidate: e.candidate.toJSON() } as never);
        };
        control.onopen = async () => {
          setPhase('transferring');
          await sender.start(files, armed.ledger, (p) => {
            sessionProgress.set(ridx, p);
            aggregate();
          });
          const s = sessions.get(ridx);
          if (s) s.done = true;
          aggregate();
          if ([...sessions.values()].every((x) => x.done)) setPhase('done');
        };
        control.onmessage = (ev) => {
          try {
            const frame = decodeFrame(ev.data as ArrayBuffer);
            if (frame.type === FrameType.HAVE) sender.onControl(frame);
          } catch {
            /* ignore malformed */
          }
        };
        sessions.set(ridx, { pc, sender, done: false });

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        rc.send({ kind: 'sdp', from: 'sender', to: ridx, sdp: offer.sdp! } as never);
        return sessions.get(ridx)!;
      };

      rc.on(async (msg) => {
        const ridx = (msg as { ridx?: number; to?: number }).ridx ?? (msg as { to?: number }).to ?? 0;
        if (msg.kind === 'peer-joined') {
          // a π opened the link: create its session + send the offer now
          setPeerCount((n) => n + 1);
          await ensureSession(ridx);
        } else if (msg.kind === 'sdp' && msg.from === 'receiver') {
          const session = await ensureSession(ridx);
          await session.pc.setRemoteDescription({ type: 'answer', sdp: (msg as { sdp: string }).sdp });
        } else if (msg.kind === 'ice' && msg.from === 'receiver') {
          const session = await ensureSession(ridx);
          await session.pc.addIceCandidate((msg as { candidate: RTCIceCandidateInit }).candidate);
        } else if (msg.kind === 'peer-left') {
          const left = (msg as { ridx?: number }).ridx;
          if (left !== undefined) {
            const session = sessions.get(left);
            if (session) {
              session.pc.close();
              sessions.delete(left);
              sessionProgress.delete(left);
            }
          }
          if (sessions.size === 0) {
            setPhase((phase) => (phase === 'transferring' ? 'armed' : phase));
          }
        }
      });
    } catch (e) {
      setError(String(e));
      setPhase('error');
    }
  }

  return (
    <div className="card">
      <h1>
        π<span>2</span>π
      </h1>
      <p className="tag">files, pi to pi — no servers in between <span style={{ color: '#4a5568' }}>[{BUILD_ID}]</span></p>

      {phase === 'idle' && (
        <>
          <div
            className="drop"
            style={dragOver ? { borderColor: '#7aa2ff', background: '#151a26' } : undefined}
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={async (e) => {
              e.preventDefault();
              setDragOver(false);
              const dropped = await collectDropped(e.dataTransfer.items);
              addFiles(dropped);
            }}
          >
            <b>Drop files or folders here</b> — or click to choose. Select as many as you
            want; they arrive to your friends as one zip. Nothing is uploaded anywhere.
          </div>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              addFiles(Array.from(e.target.files ?? []));
              e.target.value = ''; // allow re-picking the same file
            }}
          />
          {files.length > 0 && (
            <div>
              {files.map((f, i) => (
                <div className="file" key={f.name + ':' + f.size}>
                  <span className="name">{f.name}</span>
                  <span className="size">{fmt(f.size)}</span>
                  <button
                    className="secondary"
                    style={{ width: 'auto', margin: 0, padding: '4px 10px' }}
                    onClick={() => setFiles(files.filter((_, j) => j !== i))}
                  >
                    ✕
                  </button>
                </div>
              ))}
              <p className="status">
                {files.length} file{files.length > 1 ? 's' : ''} · {fmt(files.reduce((a, f) => a + f.size, 0))} total —
                drop or pick more to add
              </p>
            </div>
          )}
          <button disabled={files.length === 0} onClick={arm}>
            Arm link
          </button>
          <button className="secondary" onClick={() => dirRef.current?.click()}>
            Choose a folder instead
          </button>
          <input
            ref={dirRef}
            type="file"
            hidden
            multiple
            {...({ webkitdirectory: '' } as Record<string, string>)}
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []).map(
                (f) =>
                  new File(
                    [f],
                    (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
                    { type: f.type }
                  )
              );
              addFiles(picked);
              e.target.value = '';
            }}
          />
        </>
      )}

      {phase === 'preparing' && <p className="status">Cutting content-defined chunks + hashing…</p>}

      {(phase === 'armed' || phase === 'connecting') && (
        <>
          <p className="status">
            Armed. Zero bytes move until a π opens this — keep this tab open.
            {peerCount > 0 && (
              <span className="ok">
                {' '}
                {peerCount} π{peerCount > 1 ? 's' : ''} joined — connecting…
              </span>
            )}
          </p>
          <div className="link" title="Select and copy manually if the button fails">
            {link || 'arming…'}
          </div>
          <button className="secondary" onClick={() => copyLink(link)}>
            {copied ? 'Copied ✓' : 'Copy link'}
          </button>
          {qr && (
            <div style={{ textAlign: 'center', marginTop: 16 }}>
              <img src={qr} alt="room QR" width={180} height={180} />
            </div>
          )}
          <p className="status">Room expires in 24h — nothing is stored anywhere.</p>
        </>
      )}

      {phase === 'transferring' && <ProgressView p={progress} label="Beaming" />}
      {phase === 'done' && <p className="status ok">✓ Beamed to every connected π.</p>}
      {phase === 'error' && <p className="status err">Error: {error}</p>}
    </div>
  );
}

// ---------------- receiver ----------------

function ReceiverView({ roomCode }: { roomCode: string }) {
  const [phase, setPhase] = useState<Phase>('waiting-gesture');
  const [progress, setProgress] = useState<Progress>({ sent: 0, total: 0 });
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'fsa' | 'memory' | ''>('');
  const [health, setHealth] = useState<Health>({ connType: 'unknown', hint: '' });
  const [connState, setConnState] = useState<string>('');
  const phaseRef = useRef<Phase>('connecting');
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  const startedRef = useRef(false);

  async function catchFile() {
    if (startedRef.current) return;
    startedRef.current = true;
    setPhase('connecting');
    const frag = parseLinkFragment();
    if (!frag) {
      setError('link is missing its key fragment');
      setPhase('error');
      return;
    }
    try {
      const rc = await RoomConnection.connect(roomCode);
      const pc = new RTCPeerConnection(await buildIce(0));
      const receiver = new Receiver(b64uDecode(frag.k), frag.m);

      // negotiated channels must match the sender's ids exactly
      const channels: RTCDataChannel[] = [];
      for (let i = 0; i < CHANNELS; i++) {
        const ch = pc.createDataChannel('pi2pi-' + i, { ordered: true, negotiated: true, id: i });
        ch.binaryType = 'arraybuffer';
        channels.push(ch);
      }
      const control = channels[0];

      pc.onicecandidate = (e) => {
        if (e.candidate) rc.send({ kind: 'ice', from: 'receiver', candidate: e.candidate.toJSON() });
      };

      let ackTimer: ReturnType<typeof setInterval> | null = null;
      control.onmessage = async (ev) => {
        try {
          const frame = decodeFrame(ev.data as ArrayBuffer);
          if (frame.type === FrameType.LEDGER) {
            const ok = await receiver.ingestLedger(frame);
            if (!ok) {
              setError('ledger failed Merkle verification against the link');
              setPhase('error');
              return;
            }
            control.send(new Uint8Array([FrameType.LEDGER_ACK]));
            const mode = await receiver.openDestination();
            setMode(mode);
            setPhase('transferring');
            ackTimer = setInterval(() => {
              receiver.ackBatch(control);
              if (receiver.isComplete()) ackTimer && clearInterval(ackTimer);
            }, 250);
          } else if (frame.type === FrameType.CHUNK) {
            const done = await receiver.onChunk(frame, setProgress);
            if (done) {
              if (ackTimer) clearInterval(ackTimer);
              receiver.ackBatch(control);
              const caught = await receiver.finish();
              if (caught) {
                const url = URL.createObjectURL(caught.blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = caught.name;
                a.click();
                URL.revokeObjectURL(url);
              }
              setPhase('done');
            }
          } else if (frame.type === FrameType.HAVE) {
            void 0; // receiver→sender only
          }
        } catch (e) {
          setError(String(e));
          setPhase('error');
        }
      };

      // data channels deliver CHUNK frames (striped by the sender)
      channels.slice(1).forEach((ch) => {
        ch.onmessage = (ev) => control.onmessage?.(ev);
      });

      const probe = setInterval(async () => {
        if (pc.connectionState === 'connected') setHealth(await probeHealth(pc));
      }, 3000);

      // live connection state + hard timeout: never spin forever silently
      const stateTimer = setInterval(() => {
        setConnState(pc.connectionState);
      }, 500);
      const timeout = setTimeout(() => {
        if (pc.connectionState !== 'connected' && phaseRef.current === 'connecting') {
          setError(
            pc.connectionState === 'failed'
              ? 'Could not connect directly to the sender — your networks are blocking the P2P path (this preview has no TURN relay configured). Try the same networks/another browser, or run a deploy with Cloudflare Calls TURN.'
              : 'Handshake never completed — check the sender kept their armed tab open, then retry with a fresh link.'
          );
          setPhase('error');
        }
        clearInterval(stateTimer);
      }, 25_000);

      rc.on(async (msg) => {
        if (msg.kind === 'sdp' && msg.from === 'sender') {
          await pc.setRemoteDescription({ type: 'offer', sdp: (msg as { sdp: string }).sdp });
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          rc.send({ kind: 'sdp', from: 'receiver', sdp: answer.sdp! });
        } else if (msg.kind === 'ice' && msg.from === 'sender') {
          await pc.addIceCandidate((msg as { candidate: RTCIceCandidateInit }).candidate);
        } else if (msg.kind === 'peer-left') {
          if (!receiver.isComplete()) {
            setError('sender left before the file finished');
            setPhase('error');
          }
        } else if (msg.kind === 'error') {
          const message = (msg as { message: string }).message;
          setError(
            message === 'sender-not-online'
              ? "No sender in this room — ask them to re-open their armed tab (or re-arm a fresh link). P2P means their browser must be open."
              : message
          );
          setPhase('error');
        }
      });
    } catch (e) {
      setError(String(e));
      setPhase('error');
    }
  }

  return (
    <div className="card">
      <h1>
        π<span>2</span>π
      </h1>
      <p className="tag">catching a file, pi to pi <span style={{ color: '#4a5568' }}>[{BUILD_ID}]</span></p>
      {phase === 'waiting-gesture' && (
        <>
          <p className="status">A π is offering you a file. Catch it?</p>
          <button onClick={catchFile}>Catch the file</button>
          <p className="status" style={{ marginTop: 12 }}>
            You'll choose where to save it (Chromium) — the bytes come straight
            from the sender's browser.
          </p>
        </>
      )}
      {phase === 'connecting' && (
        <p className="status">
          Connecting to the sender's π…{connState ? ` (webrtc: ${connState})` : ''}
        </p>
      )}
      {phase === 'transferring' && (
        <>
          <ProgressView p={progress} label="Catching" />
          {health.connType !== 'unknown' && <p className="status">{health.hint}</p>}
          {mode === 'memory' && progress.total > 2 * 1024 ** 3 && (
            <p className="status warn">
              Browser without disk-streaming — over 2 GB may fail. Chromium recommended for big files.
            </p>
          )}
        </>
      )}
      {phase === 'done' && (
        <p className="status ok">
          ✓ Caught{mode === 'fsa' ? ' — saved to disk' : ' — download started'}. Merkle-verified
          against the link.
        </p>
      )}
      {phase === 'error' && <p className="status err">Error: {error}</p>}
    </div>
  );
}

function ProgressView({ p, label }: { p: Progress; label: string }) {
  const pct = p.total ? Math.round((p.sent / p.total) * 100) : 0;
  return (
    <>
      <div className="bar">
        <div style={{ width: `${pct}%` }} />
      </div>
      <p className="status">
        {label}… {pct}% · {fmt(p.sent)} / {fmt(p.total)}
      </p>
    </>
  );
}
