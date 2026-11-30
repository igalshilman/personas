// The generic webhook: any tool with an API key can wake a persona, post to the
// lobby or open a task. Support makes the keys; the user copies one from their
// Settings into the tool.
//
//   POST /Webhooks/hook
//   x-personas-key: phk_…
//   {"to": "triage", "source": "sentry", "id": "evt-1", "text": "Error rate up 4x"}
//
// The key says whose it is, and proves it, with no lookup:
//
//   phk_ base64url( version | scope | key ID | Ed25519 signature | CRC32 )
//
// 1. Garbage fails first, without any crypto: the prefix, the length, the CRC32.
// 2. The app's signature over version, scope and key ID: only the app mints
//    keys, so a key that verifies names its scope truthfully. Verifying needs
//    only the public key, so a front door could check keys without being able
//    to make them.
// 3. Then, in that scope, one read: the key wasn't revoked, and where it may send.
import {createPrivateKey, createPublicKey, hkdfSync, sign, verify, type KeyObject} from "node:crypto";
import {crc32} from "node:zlib";
import {z} from "zod";

export const HOOK_KEY_HEADER = "x-personas-key";
export const HOOK_KEY_PREFIX = "phk_";
/** How a delivery's sender shows, in the lobby, on a task and to a persona: `hook:sentry`. */
export const HOOK_PREFIX = "hook:";
/** Where a delivery goes: a persona's ID, or one of these. */
export const HOOK_PLACES = ["lobby", "board"] as const;

const VERSION = 1;
const SCOPE = 16;
const KID = 8;
const SIGNATURE = 64;
const CRC = 4;
const CLAIMS = 1 + SCOPE + KID;
const LENGTH = CLAIMS + SIGNATURE + CRC;
/** What the app signs is never anything else it signs. */
const DOMAIN = Buffer.from("personas/hook-key\0");

/** A key's claims: the user's scope (`u` and 32 hex), and the key's ID (16 hex). */
export type HookClaims = {scope: string; kid: string};

/** A delivery's body. Whose it is comes from the key, never from here. */
export const hookMessage = z.object({
  /** A persona's ID, `lobby` or `board`. Without it, where the key sends, or Chief. */
  to: z.string().min(1).max(40).optional(),
  /** What it's from, such as `sentry`: the personas see it. */
  source: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]{0,29}$/i)
    .default("webhook"),
  /** The sender's delivery ID: a redelivery with the same ID is dropped. */
  id: z.string().min(1).max(200).optional(),
  /** For the board: the task's title. Without it, the text's first line. */
  title: z.string().trim().min(1).max(120).optional(),
  text: z.string().trim().min(1).max(8000),
});
export type HookMessage = z.infer<typeof hookMessage>;

/** A key, as the user's Profile keeps it. The secret itself isn't stored: the app derives it. */
export type HookKey = {
  id: string;
  /** What it's for, such as "Sentry alerts". */
  name: string;
  /** Where its deliveries go; the body can't send them elsewhere. */
  to?: string;
  createdAt: number;
};

const claimsOf = ({scope, kid}: HookClaims) => {
  if (!/^u[0-9a-f]{32}$/.test(scope) || !/^[0-9a-f]{16}$/.test(kid)) throw new Error("Bad scope or key ID");
  return Buffer.concat([Buffer.from([VERSION]), Buffer.from(scope.slice(1), "hex"), Buffer.from(kid, "hex")]);
};
const crcOf = (bytes: Uint8Array) => {
  const out = Buffer.alloc(CRC);
  out.writeUInt32BE(crc32(bytes));
  return out;
};

/**
 * A key's claims if it is well formed: the prefix, the length and the checksum.
 * No crypto: this is what turns garbage away. It doesn't mean the key is real.
 */
export function readHookKey(key: string): (HookClaims & {claims: Buffer; signature: Buffer}) | undefined {
  if (!key.startsWith(HOOK_KEY_PREFIX)) return undefined;
  const bytes = Buffer.from(key.slice(HOOK_KEY_PREFIX.length), "base64url");
  if (bytes.length !== LENGTH || bytes[0] !== VERSION) return undefined;
  if (!crcOf(bytes.subarray(0, LENGTH - CRC)).equals(bytes.subarray(LENGTH - CRC))) return undefined;
  const claims = bytes.subarray(0, CLAIMS);
  return {
    scope: `u${claims.subarray(1, 1 + SCOPE).toString("hex")}`,
    kid: claims.subarray(1 + SCOPE).toString("hex"),
    claims,
    signature: bytes.subarray(CLAIMS, CLAIMS + SIGNATURE),
  };
}

/** The claims of a key the app made, checked with its public key; otherwise undefined. */
export function verifyHookKey(key: string, publicKey: KeyObject): HookClaims | undefined {
  const read = readHookKey(key);
  if (!read || !verify(null, Buffer.concat([DOMAIN, read.claims]), publicKey, read.signature)) return undefined;
  return {scope: read.scope, kid: read.kid};
}

/** The DER header of a PKCS #8 Ed25519 private key; its 32-byte seed follows. */
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

/** An Ed25519 key pair from its 32-byte seed. */
export function ed25519FromSeed(seed: Uint8Array): {privateKey: KeyObject; publicKey: KeyObject} {
  if (seed.length !== 32) throw new Error("An Ed25519 seed has 32 bytes");
  const privateKey = createPrivateKey({key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8"});
  return {privateKey, publicKey: createPublicKey(privateKey)};
}

/** Makes and checks keys. Its key pair is derived from the app's secret: a new secret voids every key. */
export class HookKeyMaker {
  private readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;

  constructor(secret: string) {
    if (secret.length < 16) throw new Error("The secret for webhook keys must have at least 16 characters");
    const seed = Buffer.from(hkdfSync("sha256", secret, "personas", "hook-key/ed25519", 32));
    ({privateKey: this.privateKey, publicKey: this.publicKey} = ed25519FromSeed(seed));
  }

  /** The key for a scope and key ID. Ed25519 signs deterministically: the same claims make the same key. */
  make(claims: HookClaims): string {
    const bytes = claimsOf(claims);
    const signature = sign(null, Buffer.concat([DOMAIN, bytes]), this.privateKey);
    const body = Buffer.concat([bytes, signature]);
    return HOOK_KEY_PREFIX + Buffer.concat([body, crcOf(body)]).toString("base64url");
  }

  verify(key: string): HookClaims | undefined {
    return verifyHookKey(key, this.publicKey);
  }
}
