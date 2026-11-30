// The generic webhook: any tool that can sign can wake a persona, post to the
// lobby or open a task. The sender holds an Ed25519 private key; the user
// registers its public key in their Profile, and the envelope names their scope.
// A signature checks only against the keys of the scope the envelope names, so
// a key one user registered can't reach anyone else.
//
//   POST /Webhooks/hook
//   x-personas-signature: <base64url Ed25519 signature of the body, exactly as sent>
//   {"scope": "u…", "key": "k…", "id": "evt-1", "at": 1764500000000,
//    "source": "sentry", "to": "triage", "text": "…"}
import {createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject} from "node:crypto";
import {z} from "zod";

export const HOOK_SIGNATURE_HEADER = "x-personas-signature";
/** How far a delivery's `at` may be from now: older ones are refused, so a captured one can't be replayed later. */
export const HOOK_MAX_AGE_MS = 5 * 60_000;
/** Where a delivery goes: a persona's ID, or one of these. */
export const HOOK_PLACES = ["lobby", "board"] as const;

const name = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,29}$/i);
/** How a delivery's sender shows, in the lobby, on a task and to a persona: `hook:sentry`. */
export const HOOK_PREFIX = "hook:";

export const hookEnvelope = z.object({
  /** The user's scope, as their Settings show it. */
  scope: z.string().regex(/^u[0-9a-f]{32}$/),
  /** The ID of the registered key that signed it. */
  key: name,
  /** The sender's delivery ID: a redelivery with the same ID is dropped. */
  id: z.string().min(1).max(200),
  /** When it was sent, in milliseconds since the epoch. */
  at: z.number().int(),
  /** What it's from, such as `sentry` or `stripe`: the personas see it. */
  source: name,
  /** A persona's ID, `lobby` or `board`. Without it, where the key sends, or Chief. */
  to: z.string().min(1).max(40).optional(),
  /** For the board: the task's title. Without it, the text's first line. */
  title: z.string().trim().min(1).max(120).optional(),
  text: z.string().trim().min(1).max(8000),
});
export type HookEnvelope = z.infer<typeof hookEnvelope>;

/** A sender's key, registered in the user's Profile. */
export type HookKey = {
  id: string;
  /** Who holds the private key, such as "Sentry relay". */
  name: string;
  /** The Ed25519 public key: its 32 bytes, base64url. */
  publicKey: string;
  /** Where its deliveries go; the envelope can't send them elsewhere. */
  to?: string;
  addedAt: number;
};

/**
 * The 32 bytes of an Ed25519 public key, base64url, from a PEM (as `openssl`
 * writes it) or the bytes themselves in base64 or base64url. Throws for
 * anything else.
 */
export function publicKeyOf(input: string): string {
  const text = input.trim();
  const key = text.startsWith("-----BEGIN")
    ? createPublicKey(text)
    : createPublicKey({key: {kty: "OKP", crv: "Ed25519", x: Buffer.from(text, "base64").toString("base64url")}, format: "jwk"});
  const jwk = key.export({format: "jwk"});
  if (key.asymmetricKeyType !== "ed25519" || !jwk.x || Buffer.from(jwk.x, "base64url").length !== 32)
    throw new Error("Not an Ed25519 public key.");
  return jwk.x;
}

/** Whether `signature` is `publicKey`'s signature of `body`. */
export function hookSignatureMatches(publicKey: string, body: Uint8Array, signature: string): boolean {
  try {
    const key = createPublicKey({key: {kty: "OKP", crv: "Ed25519", x: publicKey}, format: "jwk"});
    return verify(null, body, key, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** A new key pair: the private key as PEM, for the sender; the public key, for the Profile. */
export function newHookKeyPair(): {privateKey: string; publicKey: string} {
  const {privateKey, publicKey} = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({format: "pem", type: "pkcs8"}).toString(),
    publicKey: publicKeyOf(publicKey.export({format: "pem", type: "spki"}).toString()),
  };
}

/** The body and headers of a signed delivery. `at` defaults to now. */
export function signHook(
  privateKey: string | KeyObject,
  envelope: Omit<HookEnvelope, "at"> & {at?: number},
): {body: string; headers: Record<string, string>} {
  const body = JSON.stringify({...envelope, at: envelope.at ?? Date.now()});
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const signature = sign(null, Buffer.from(body), key).toString("base64url");
  return {body, headers: {"content-type": "application/json", [HOOK_SIGNATURE_HEADER]: signature}};
}
