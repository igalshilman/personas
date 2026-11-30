// Sealing with a secret: AES-256-GCM, with a key derived from the secret for
// each purpose, so one secret can't open what another purpose sealed. The IV is
// derived from the value, so sealing is deterministic: a replayed Restate
// invocation writes the same bytes, and equal values seal to equal bytes (the
// one thing it reveals). Opening fails closed: a wrong key or a changed value
// throws.
//
// The app seals credentials with APP_SECRET; the UI server wraps them on their
// way in with a transport key the two share, and seals its session cookie.
import {createCipheriv, createDecipheriv, createHmac, hkdfSync} from "node:crypto";

const MAGIC = Buffer.from("SEAL1");
const IV = 12;
const TAG = 16;

export class Sealer {
  private readonly enc: Buffer;
  private readonly mac: Buffer;

  constructor(secret: string, purpose: string) {
    if (secret.length < 16) throw new Error(`The secret for ${purpose} must have at least 16 characters`);
    this.enc = Buffer.from(hkdfSync("sha256", secret, "personas", `${purpose}/enc`, 32));
    this.mac = Buffer.from(hkdfSync("sha256", secret, "personas", `${purpose}/iv`, 32));
  }

  seal(plain: Uint8Array): Buffer {
    const iv = createHmac("sha256", this.mac).update(plain).digest().subarray(0, IV);
    const cipher = createCipheriv("aes-256-gcm", this.enc, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
  }

  open(sealed: Uint8Array): Buffer {
    const buf = Buffer.from(sealed);
    if (!isSealed(buf)) throw new Error("Not a sealed value");
    const iv = buf.subarray(MAGIC.length, MAGIC.length + IV);
    const tag = buf.subarray(MAGIC.length + IV, MAGIC.length + IV + TAG);
    const decipher = createDecipheriv("aes-256-gcm", this.enc, iv);
    decipher.setAuthTag(tag);
    // A wrong key or a changed value throws here.
    return Buffer.concat([decipher.update(buf.subarray(MAGIC.length + IV + TAG)), decipher.final()]);
  }

  /** A value sealed into a string, to travel inside JSON. */
  sealText(value: unknown): string {
    return this.seal(Buffer.from(JSON.stringify(value))).toString("base64url");
  }

  openText<T>(text: string): T {
    return JSON.parse(this.open(Buffer.from(text, "base64url")).toString("utf8")) as T;
  }
}

export const isSealed = (buf: Uint8Array) =>
  buf.length > MAGIC.length && Buffer.from(buf.subarray(0, MAGIC.length)).equals(MAGIC);
