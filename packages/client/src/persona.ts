// A persona: one always-on agent of a user, as its own virtual object keyed by
// its ID inside the user's scope. Work reaches it from the user's chat, the
// lobby, routines, app events and teammates; Restate queues it, one turn at a
// time.
import * as restate from "@restatedev/restate-sdk-gen";
import type {Message} from "@restatedev/agentlib";
import {z} from "zod";

export type WorkKind = "chat" | "routine" | "event" | "request" | "replies" | "slack" | "lobby" | "task";
export type Work = {
  id: string;
  kind: WorkKind;
  text: string;
  /** Who it came from: the persona that asked, the teammates that answered, or the Slack user. */
  from?: string;
  /** How many teammate messages led to this work. Caps chains of messages. */
  hops?: number;
  /** Work that began in the lobby or on a task: its answers go back there. */
  origin?: "lobby" | "task";
  /** A lobby message to no one in particular, or a new task: every persona gets it, and may pass. */
  toAll?: boolean;
  /** For task work: the task on the board it's about. Its answer is a comment there. */
  taskId?: string;
};

export type Outcome = {
  status: "completed" | "stopped" | "interrupted" | "skipped" | "failed";
  text: string;
};

export type Status = {
  active?: {invocationId: string; work: Work};
};

export const personaContract = restate.iface.object("Persona", {
  unseal: restate.iface.json<void, number>({description: "Rewrite state an earlier version sealed as plain JSON. Admin."}),
  deliver: restate.iface.json<Work, Outcome>({description: "Run one turn on a piece of work."}),
  // Validated: an empty steering message or reason would fail the running turn.
  chat: restate.iface.shared.schemas({
    input: z.object({text: z.string().trim().min(1)}),
    output: z.object({steered: z.boolean()}),
    description: "A message from the user. Steers the running turn; otherwise starts one.",
  }),
  // A lobby message to everyone, for a running turn. The same message is also
  // queued with `deliver`, which is skipped if the turn took it.
  overhear: restate.iface.shared.json<{n: number; from: string; text: string}, boolean>({
    description: "Something said in the lobby to everyone. Steers a running turn; otherwise nothing.",
  }),
  interrupt: restate.iface.shared.schemas({
    input: z.object({reason: z.string().trim().min(1).default("Stopped by the user.")}),
    output: z.boolean(),
    description: "Stop the running turn and everything it waits for.",
  }),
  note: restate.iface.json<{key: string; note?: string}, string>({
    description:
      "Save a note, or forget it without `note`. For the persona's turns in Slack threads, which run elsewhere.",
  }),
  status: restate.iface.shared.json<void, Status>(),
  // Messages from `from`, or the newest `last` of them. `next` is where the page ends.
  history: restate.iface.shared.json<
    {from?: number; limit?: number; last?: number} | void,
    {messages: Message[]; next: number}
  >(),
  memory: restate.iface.shared.json<void, Record<string, string>>(),
});
