// One Slack thread: its own conversation with the user's primary persona, as a
// virtual object in the user's scope, keyed `<channel>-<threadTs>`. Each thread
// is its own queue, so two threads run at the same time, and neither waits for
// the persona's other work.
import * as restate from "@restatedev/restate-sdk-gen";
import {ME} from "./scope.js";
import type {Outcome, Status, Work} from "./persona.js";

export type SlackMessage = {ts: string; user: string; text: string; mention: boolean};

export const threadContract = restate.iface.object("Thread", {
  unseal: restate.iface.json<void, number>({description: "Rewrite state an earlier version sealed as plain JSON. Admin."}),
  message: restate.iface.shared.json<
    SlackMessage,
    {action: "ignored" | "answered" | "stopped" | "steered" | "queued"}
  >({
    description:
      "A Slack message in this thread. Starts a turn, steers the running one, or stops it.",
  }),
  turn: restate.iface.json<Work, Outcome>({description: "Run one turn. Internal."}),
  status: restate.iface.shared.json<void, Status & {requester?: string}>(),
});

/** A Slack thread's key: its channel and first message. Its user is the scope it lives in. */
export const threadKey = (channel: string, ts: string) => `${channel}-${ts}`;

export function splitThreadKey(key: string): {userId: string; channel: string; ts: string} {
  const at = key.indexOf("-");
  const channel = key.slice(0, at);
  const ts = key.slice(at + 1);
  if (at < 1 || !ts) throw new Error("Thread key must be <channel>-<ts>");
  return {userId: ME, channel, ts};
}
