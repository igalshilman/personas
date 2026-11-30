// Credentials are sealed with APP_SECRET: AES-256-GCM, with a key derived from
// the secret for each purpose. The IV is derived from the value, so sealing is
// deterministic: a replayed invocation writes the same bytes, and equal values
// seal to equal bytes (the one thing it reveals). Opening fails closed: a wrong
// key or a changed value throws.
//
// The UI server wraps credentials on their way in with a transport key of its
// own, so the app receives them sealed and the UI never has APP_SECRET.
//
// Everything else in state is plain JSON, readable in the Restate UI. State an
// earlier version sealed still reads with the same APP_SECRET, and is plain
// again on its next write.
import {HookKeyMaker} from "@personas/client/hook";
import {isSealed, Sealer} from "@personas/client/seal";
import * as restate from "@restatedev/restate-sdk-gen";
import type {ConversationStore} from "@restatedev/agentlib";

export {Sealer};


const secret = process.env.APP_SECRET;
const transportSecret = process.env.CREDENTIALS_TRANSPORT_KEY;

/** Seals credentials at rest: only this app opens them, right where they're used. */
export const credentials = secret ? new Sealer(secret, "credentials") : undefined;
/** Makes the webhook's API keys, and checks them. A new APP_SECRET voids every key. */
export const hookKeys = secret ? new HookKeyMaker(secret) : undefined;
/** Opens what the UI server wrapped on the way in. */
export const transport = transportSecret ? new Sealer(transportSecret, "transport") : undefined;

/**
 * The serde for state: plain JSON. A value an earlier version sealed is opened
 * with the secret it was sealed with; nothing new is sealed with it.
 */
export function stateSerde(appSecret?: string): restate.Serde<any> {
  const legacy = appSecret ? new Sealer(appSecret, "state") : undefined;
  return {
    contentType: "application/json",
    serialize(value: unknown): Uint8Array {
      return value === undefined ? new Uint8Array() : Buffer.from(JSON.stringify(value));
    },
    deserialize(data: Uint8Array): unknown {
      if (data.length === 0) return undefined;
      if (!isSealed(data)) return JSON.parse(Buffer.from(data).toString("utf8"));
      // Throw rather than read "no value": a handler could overwrite real state with an empty one.
      if (!legacy) throw new Error("This state was sealed by an earlier version, and APP_SECRET is not set");
      return JSON.parse(legacy.open(data).toString("utf8"));
    },
  };
}

/** The serde for every state value. */
export const stateJson = stateSerde(secret);

/** agentlib's conversation chunks, through the same serde. */
export const stateStore: ConversationStore = {
  *get<T>(key: string) {
    return ((yield* restate.sharedState().get<T>(key, stateJson)) ?? undefined) as T | undefined;
  },
  *set<T>(key: string, value: T) {
    restate.state().set(key, value, stateJson);
  },
};

/** Rewrites every key of this object as plain JSON: for state an earlier version sealed. */
export function* unsealAll(): restate.Operation<number> {
  const keys = yield* restate.state().keys();
  for (const key of keys) {
    const value = yield* restate.state().get<unknown>(key, stateJson);
    if (value !== null && value !== undefined) restate.state().set(key, value, stateJson);
  }
  return keys.length;
}
