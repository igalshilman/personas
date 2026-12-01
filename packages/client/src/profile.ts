// A user's account: the personas, the apps they may use, where updates go,
// routines and triggers, approval rules, credentials, MCP servers, the activity
// feed and pending approvals. One virtual object per user owns all of it, so
// every change is serialized without locks.
import * as restate from "@restatedev/restate-sdk-gen";
import {z} from "zod";
import type {HookKey} from "./hook.js";

/** Connectors a persona can be granted, plus team abilities. */
export const appKind = z.enum(["github", "web"]);
export type AppKind = z.infer<typeof appKind>;
/** An MCP server's ID, as the user's setup names it. */
export const mcpId = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
/** A grant to use one MCP server's tools: `mcp:<id>`. */
export const mcpGrant = z
  .string()
  .regex(/^mcp:[a-z][a-z0-9-]{0,23}$/, "An MCP grant is mcp:<server id>") as unknown as z.ZodType<`mcp:${string}`>;
const appGrant = z.enum([...appKind.options, "research"]);
/** What a created persona may be granted: apps, team abilities, MCP servers. */
export const grant = z.union([appGrant, mcpGrant]);
/** Also the built-ins' own: `admin` manages the setup, `schedule` the routines. */
export const anyGrant = z.union([appGrant, z.enum(["admin", "schedule"]), mcpGrant]);
export type Grant = z.infer<typeof anyGrant>;

/** A remote MCP server the user added: its tools become a persona's when granted. */
export type McpServer = {
  id: string;
  name: string;
  url: string;
  /** How it signs in: not at all, OAuth (discovered from the server), or a token. */
  auth: "none" | "oauth" | "token";
  /** Tools the server marks read-only: they run freely; the rest ask the user first. */
  readOnly: string[];
  addedAt: number;
};
/** What a credential is for: a connector, or an MCP server as `mcp:<id>`. */
export type CredentialTarget = AppKind | `mcp:${string}`;

export const persona = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
  name: z.string(),
  role: z.string().describe("The persona's job, in its own words: its instructions."),
  grants: z.array(anyGrant),
  /** The primary persona coordinates the others: only it can ask them for work. */
  primary: z.boolean().default(false),
});
export type Persona = z.infer<typeof persona>;

/** Where updates go besides the feed. `routes` picks which kinds of entries. */
export const sink = z.object({
  id: z.string(),
  kind: z.enum(["slack", "webhook"]),
  target: z.string().describe("A Slack user or channel ID, or a URL."),
  routes: z.array(z.enum(["decision", "done", "update"])),
});
export type Sink = z.infer<typeof sink>;

export const when = z.union([
  z.object({once: z.object({inMinutes: z.number().min(1)})}),
  z.object({every: z.object({minutes: z.number().int().min(5)})}),
  z.object({
    daily: z.object({
      hour: z.number().int().min(0).max(23),
      minute: z.number().int().min(0).max(59),
      weekdaysOnly: z.boolean().default(false),
    }),
  }),
]);
export type When = z.infer<typeof when>;

export const routineSpec = z.object({
  id: z.string().optional(),
  personaId: z.string(),
  instruction: z.string(),
  when: when.describe("UTC. `once` for a one-off follow-up."),
});
export type RoutineSpec = z.infer<typeof routineSpec>;
export type Routine = Required<RoutineSpec> & {token: string; nextAt: number};

export const trigger = z.object({
  id: z.string(),
  personaId: z.string(),
  source: z.enum(["slack", "github"]),
  channel: z.string().optional(),
  phrase: z.string().optional().describe("Fires only when the text contains this."),
  instruction: z.string().default(""),
});
export type Trigger = z.infer<typeof trigger>;

/** Something that happened in a connected app, from a webhook. */
export const appEvent = z.object({
  id: z.string().describe("The delivery ID: also the idempotency key."),
  source: z.enum(["slack", "github"]),
  actor: z.string().optional(),
  channel: z.string().optional(),
  text: z.string(),
});
export type AppEvent = z.infer<typeof appEvent>;

export type Facts = {name: string; timezone: "UTC"; slackUser: string};
export type Rule = "allow" | "ask";

export type FeedKind =
  | "started"
  | "update"
  | "done"
  | "failed"
  | "decision"
  | "approved"
  | "denied"
  | "expired"
  | "event"
  | "routine"
  | "quiet";
/** A Slack thread: a channel and the timestamp of the thread's first message. */
export type SlackPlace = {channel: string; ts: string};
export type FeedEntry = {
  id: string;
  at: number;
  personaId?: string;
  kind: FeedKind;
  text: string;
  /** An approval card's code: Slack shows buttons for it. */
  code?: string;
  /** Work in a Slack thread: its cards and outcomes go there, not to the sinks. */
  thread?: SlackPlace;
};

export type Card = {
  code: string;
  personaId: string;
  tool: string;
  input: unknown;
  invocationId: string;
  signalName: string;
  expiresAt: number;
  /** Asked in a Slack thread: the card goes there. */
  thread?: SlackPlace;
};

/** What a persona's turn reads when it starts. */
export type Snapshot = {
  facts: Facts;
  personas: Persona[];
  apps: AppKind[];
  /** What every persona should know about the user, in every prompt. */
  notes: Record<string, string>;
  /** Connectors with a saved credential: their tools use the real service. */
  credentials: AppKind[];
  /** The user's MCP servers. */
  mcpServers: McpServer[];
  /** The team's latest finished work, newest last: every persona knows what's been going on. */
  recent: {personaId?: string; at: number; text: string}[];
};

/** A field of a credential the user types into the app, never into chat. */
export type CredentialField = {key: string; label: string; secret: boolean};
/** A saved credential, as anyone may see it: never the secret. */
export type CredentialInfo = {
  via: "token" | "oauth";
  hint: string;
  savedAt: number;
  /** What kind of token it is, when its prefix says: "classic token", "fine-grained token". */
  kind?: string;
  /** It replaced a credential that was exactly the same. */
  same?: boolean;
};

/** "classic token …IYAQ, the same one as before": how the feed and Support speak of a credential. */
export const describeCredential = ({kind, hint, same}: CredentialInfo) =>
  `${kind ?? "token"} …${hint}${same ? ", the same one as before" : ""}`;
/** A persona waiting for the user to enter a credential in the app. */
export type CredentialRequest = {
  code: string;
  connector: CredentialTarget;
  personaId: string;
  reason: string;
  invocationId: string;
  signalName: string;
  expiresAt: number;
};
export type CredentialOutcome = "saved" | "cancelled" | "expired";

/** Everything on the user's page: the setup Support manages, and Scheduler's routines. */
export type Settings = {
  facts: Facts;
  personas: Persona[];
  connectors: {
    kind: AppKind;
    name: string;
    does: string;
    connected: boolean;
    usedBy: string[];
    credential?: CredentialInfo;
    fields?: CredentialField[];
    help?: string;
  }[];
  mcpServers: (McpServer & {credential?: CredentialInfo; usedBy: string[]})[];
  sinks: Sink[];
  triggers: Trigger[];
  rules: Record<string, Rule>;
  notes: Record<string, string>;
  routines: (Routine & {next: string})[];
  /** The generic webhook's keys, and where it's reached (HOOK_URL), if the app knows. */
  hooks: {keys: HookKey[]; url?: string};
};

/** Where a persona's own conversation stands, as the persona last reported it. */
export type PersonaRevision = {
  /** Goes up with every report; the Profile keeps the highest, whatever order they arrive in. */
  revision: number;
  /** How many messages the persona's conversation holds: `Persona.history` reads past it. */
  messages: number;
  busy: boolean;
};

/**
 * The one place a consumer polls. `revision` goes up whenever any of it
 * changes; then it fetches only what's new: a persona's messages past the
 * count it has, or the feed past the entry it has.
 */
export type Changes = {
  revision: number;
  personas: (Pick<Persona, "id" | "name" | "primary"> & Partial<PersonaRevision>)[];
  approvals: Card[];
  /** The newest feed entry's ID. */
  lastFeed?: string;
  /** How many messages the lobby has had. */
  lobby: number;
  /** The task board's revision: it moves with every change to a task. */
  board: number;
  /** Credentials a persona waits for: the app asks for them in a dialog. */
  credentialRequests: (Omit<CredentialRequest, "invocationId" | "signalName"> & {
    name: string;
    fields: CredentialField[];
    help: string;
    /** An MCP server that signs in with OAuth: the dialog offers the sign-in. */
    oauth?: boolean;
  })[];
};

export const setupInput = z.object({
  facts: z.object({name: z.string(), timezone: z.literal("UTC"), slackUser: z.string()}),
  personas: z.array(persona),
  apps: z.array(appKind),
  sinks: z.array(sink),
  routines: z.array(routineSpec),
  triggers: z.array(trigger),
});
export type SetupInput = z.infer<typeof setupInput>;

const json = <I, O>(opts?: {description?: string}) => restate.iface.json<I, O>(opts);
const read = <I, O>() => restate.iface.shared.json<I, O>();

export const profileContract = restate.iface.object("Profile", {
  unseal: restate.iface.json<void, number>({description: "Rewrite state an earlier version sealed as plain JSON. Admin."}),
  // Configuration, from the user's app.
  setup: restate.iface.schemas({input: setupInput, description: "Replace the whole profile."}),
  /** A new user's team, the first time they sign in: Chief, and the built-ins. Then a no-op. */
  provision: json<{name: string}, boolean>(),
  upsertPersona: json<Persona, void>(),
  removePersona: json<{id: string}, void>(),
  connectApp: json<{kind: AppKind}, void>(),
  disconnectApp: json<{kind: AppKind}, void>(),
  addSink: json<Sink, void>(),
  removeSink: json<{id: string}, boolean>(),
  addTrigger: json<Trigger, void>(),
  removeTrigger: json<{id: string}, boolean>(),

  // The generic webhook's API keys. Support makes them; the user copies one from Settings.
  addHookKey: json<{name: string; to?: string}, HookKey>(),
  removeHookKey: json<{id: string}, boolean>(),
  hookKey: restate.iface.shared.json<{id: string}, HookKey | null>({description: "Whether a key still stands, and where it sends. Internal."}),
  /** A key's secret, sealed with the transport key: only the UI server opens it, to show the user. */
  hookSecret: restate.iface.shared.json<{id: string}, {sealed: string}>(),
  setRule: json<{tool: string; rule: Rule}, void>(),
  // Credentials: typed into the app, never into chat. `wrapped` is sealed with
  // the UI server's transport key; the Profile re-seals it with its own.
  requestCredential: json<Omit<CredentialRequest, "expiresAt">, void>({description: "Internal."}),
  saveCredential: json<{connector: AppKind; wrapped: string; via: "token" | "oauth"}, CredentialInfo>(),
  cancelCredentialRequest: json<{code: string}, void>(),
  expireCredentialRequest: json<{code: string}, void>({description: "Internal."}),
  closeCredentialRequest: json<{code: string}, void>({description: "Internal."}),
  forgetCredential: json<{connector: AppKind}, boolean>(),
  /** The credential sealed with the app's key: only its tools open it, right where they use it. */
  credential: restate.iface.shared.json<{connector: AppKind}, {sealed: string} | null>(),

  // MCP servers: added by Support, signed in to through the app.
  addMcpServer: json<Omit<McpServer, "addedAt">, McpServer>(),
  setMcpReadOnly: json<{id: string; readOnly: string[]}, void>({description: "Internal."}),
  removeMcpServer: json<{id: string}, boolean>(),
  saveMcpCredential: json<{id: string; wrapped: string; via: "token" | "oauth"}, CredentialInfo>(),
  /** A refreshed OAuth token, already sealed with the app's key. Internal. */
  storeMcpToken: json<{id: string; sealed: string}, void>({description: "Internal."}),
  forgetMcpCredential: json<{id: string}, boolean>(),
  mcpCredential: restate.iface.shared.json<{id: string}, {sealed: string; via: "token" | "oauth"} | null>(),

  // Notes for the whole team. Without `note`, forgets it.
  note: json<{key: string; note?: string}, string>(),

  // Routines: the user's, and the ones personas create for themselves.
  schedule: json<RoutineSpec, {id: string; nextAt: string}>(),
  cancelSchedule: json<{id: string; personaId?: string}, {cancelled: boolean}>(),
  runNow: json<{id: string}, void>(),
  fire: json<{id: string; token: string}, void>({description: "A routine's timer. Internal."}),

  // Personas report each change to their conversation; consumers poll `changes`.
  changed: json<PersonaRevision & {personaId: string}, void>({description: "Internal."}),
  lobbyChanged: json<{messages: number}, void>({description: "Internal."}),
  boardChanged: json<{revision: number}, void>({description: "Internal."}),

  // Events and outputs.
  ingest: json<AppEvent, void>({description: "An event from a webhook."}),
  publish: json<Omit<FeedEntry, "id" | "at"> & {tokens?: number}, void>(),

  // Approvals: one place decides, so an answer and the expiry can't both win.
  openApproval: json<Omit<Card, "expiresAt">, {allowed: true} | {code: string}>(),
  // `by`: the Slack user who answered. Only the owner may; without it, the owner's app answers.
  decide: json<{code: string; choice: "once" | "always" | "deny"; by?: string}, string>(),
  expireApproval: json<{code: string}, void>({description: "Internal."}),
  closeApproval: json<{code: string}, void>({description: "Internal."}),

  // Reads, while anything else runs.
  snapshot: read<void, Snapshot>(),
  changes: read<void, Changes>(),
  settings: read<void, Settings>(),
  feed: read<{limit?: number} | void, FeedEntry[]>(),
  schedules: read<void, (Routine & {next: string})[]>(),
  approvals: read<void, Card[]>(),
  usage: read<void, Record<string, number>>(),
});

/** A persona's key: its own ID. Its user is the scope it lives in. */
export const personaKey = (personaId: string) => personaId;
