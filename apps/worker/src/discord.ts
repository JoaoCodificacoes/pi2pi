// π2π M7 — Discord bot interactions endpoint.
//
// POST /interactions: Ed25519-verified (Discord's scheme), handles:
//   PING (type 1)  -> { type: 1 }
//   /pi (type 2)   -> creates a room (limited per Discord user id) and
//                     replies ephemerally with the π2π link. The sender opens
//                     it in their browser and drops the actual file —
//                     Discord's 8 MB/Nitro limits never apply because the
//                     file never touches Discord.

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function verifyDiscordSignature(
  publicKeyHex: string,
  timestamp: string,
  signatureHex: string,
  body: string
): Promise<boolean> {
  try {
    const keyBytes = hexToBytes(publicKeyHex);
    // Workers accept raw 32-byte Ed25519 public keys
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, ['verify']);
    const sig = hexToBytes(signatureHex);
    const data = new TextEncoder().encode(timestamp + body);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, data);
  } catch {
    return false;
  }
}

export interface Interaction {
  type: number;
  data?: { name: string };
  member?: { user?: { id: string } };
  user?: { id: string };
}

export interface InteractionResponse {
  type: number;
  data?: {
    flags?: number;
    content?: string;
  };
}

/** The ephemeral /pi reply — a link dispenser, never a file pipe. */
export function piCommandResponse(origin: string, roomCode: string): InteractionResponse {
  const link = `${origin}/r/${roomCode}`;
  return {
    type: 4,
    data: {
      flags: 64, // Ephemeral — only the invoking user sees the link
      content:
        `📤 **π2π room armed**\n` +
        `Open this in your browser to attach the file (any size — Discord limits never apply):\n` +
        `${link}\n\n` +
        `Share it with whoever needs the file. Keep your tab open — the bytes stream π→π from your browser, nothing is stored anywhere.`,
    },
  };
}
