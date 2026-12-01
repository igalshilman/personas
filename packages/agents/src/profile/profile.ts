// The Profile object. It only changes state and sends messages: it never waits
// on a persona or on I/O. Personas call it and wait for the answer, so if it
// waited on them, the two could wait on each other forever.
import * as restate from "@restatedev/restate-sdk-gen";
import {SendOpts, TerminalError} from "@restatedev/restate-sdk";
import {outboxContract} from "../outbox.js";
import {parseAnswer, type Choice} from "./answers.js";
import {personaContract, type Work} from "@personas/client/persona";
import {
  anyGrant,
  personaKey,
  profileContract,
  type AppKind,
  type Card,
  type CredentialField,
  describeCredential,
  type CredentialInfo,
  type CredentialOutcome,
  type CredentialRequest,
  type CredentialTarget,
  type Facts,
  type FeedEntry,
  type McpServer,
  type Persona,
  type PersonaRevision,
  type Routine,
  type RoutineSpec,
  type Rule,
  type Sink,
  type Snapshot,
  type Trigger,
} from "@personas/client/profile";
import {HOOK_PLACES, type HookKey} from "@personas/client/hook";
import {checkNote} from "../persona/memory.js";
import {lobbyContract} from "@personas/client/lobby";
import {worldContract} from "@personas/client/world";
import {sampleWorld} from "../world/fixtures.js";
import {BUILTINS, CONNECTORS, RESERVED} from "./builtins.js";
import {credentials, hookKeys, stateJson, transport, unsealAll} from "../sealed.js";
import {nextTime} from "./schedule.js";
import {inScope} from "../scope.js";

/** A background approval nobody answers is a no after this long (Grok Bot: 30 minutes). */
const APPROVAL_TTL_MS = 30 * 60_000;
/** The feed keeps at least this many entries; older chunks are deleted. */
const FEED_SIZE = 100;
/** Entries per chunk: an event rewrites one chunk, never the whole feed. */
const CHUNK = 20;
/** Enough chunks to always hold FEED_SIZE entries, plus the one being filled. */
const KEEP_CHUNKS = Math.ceil(FEED_SIZE / CHUNK) + 1;
/** The feed keeps the gist of an answer; the full one is in the persona's conversation. */
const ENTRY_CHARS = 280;
/** How many webhook keys a user may have. */
const MAX_HOOK_KEYS = 20;
/** How many finished tasks every persona sees, as the team's recent work. */
const RECENT = 8;

type FeedMeta = {next: number; first: number; lastId?: string};

/** The Profile's keys that every invocation gets up front: all small. */
const PRELOAD = [
  "facts",
  "personas",
  "apps",
  "sinks",
  "routines",
  "triggers",
  "rules",
  "approvals",
  "usage",
  "notes",
  "revisions",
  "revision",
  "lobby",
  "board",
  "credentials",
  "credentialRequests",
  "mcpServers",
  "mcpCredentials",
  "hookKeys",
  "feed/meta",
  "recent",
];

const chunkKey = (i: number) => `feed/${i}`;
const readChunk = (i: number) => restate.sharedState().get<FeedEntry[]>(chunkKey(i), stateJson);

/** The gist of a finished task, for every persona's prompt. */
const gist = ({personaId, at, text}: FeedEntry) => ({personaId, at, text: text.split("\n")[0]!.slice(0, 160)});
const finished = (e: FeedEntry) => e.kind === "done" || e.kind === "update";

const trimmed = (e: FeedEntry): FeedEntry =>
  e.text.length > ENTRY_CHARS ? {...e, text: `${e.text.slice(0, ENTRY_CHARS - 1)}…`} : e;

/** Appends to the newest chunk, and deletes chunks older than the feed keeps. */
function* appendFeed(entry: FeedEntry) {
  const meta = (yield* get("feed/meta")) ?? {next: 0, first: 0};
  const i = Math.floor(meta.next / CHUNK);
  const chunk = meta.next % CHUNK === 0 ? [] : ((yield* readChunk(i)) ?? []);
  chunk.push(trimmed(entry));
  restate.state().set(chunkKey(i), chunk, stateJson);
  meta.next += 1;
  meta.lastId = entry.id;
  while (i - meta.first + 1 > KEEP_CHUNKS) restate.state().clear(chunkKey(meta.first++));
  set("feed/meta", meta);
  if (finished(entry)) set("recent", [...((yield* get("recent")) ?? []), gist(entry)].slice(-RECENT));
  yield* bump();
}

/** The newest `limit` entries, oldest first: from the newest chunks back. */
function* readFeed(limit: number): restate.Operation<FeedEntry[]> {
  const meta = yield* get("feed/meta");
  if (!meta) return [];
  const out: FeedEntry[] = [];
  for (let i = Math.floor((meta.next - 1) / CHUNK); i >= meta.first && out.length < limit; i--)
    out.unshift(...((yield* readChunk(i)) ?? []));
  return out.slice(-limit);
}

// Each piece of the profile is its own small state key; the feed's chunks are `feed/<i>`.
type State = {
  facts: Facts;
  personas: Record<string, Persona>;
  apps: AppKind[];
  sinks: Record<string, Sink>;
  routines: Record<string, Routine>;
  triggers: Record<string, Trigger>;
  rules: Record<string, Rule>;
  /** The feed's chunks: how many entries were ever written, the oldest kept chunk, the last ID. */
  "feed/meta": FeedMeta;
  /** The team's latest finished work: what every persona sees. */
  recent: Snapshot["recent"];
  approvals: Record<string, Card>;
  usage: Record<string, number>;
  notes: Record<string, string>;
  /** Where each persona's conversation stands, as it last reported. */
  revisions: Record<string, PersonaRevision>;
  /** Goes up with every change a `changes` consumer sees. Never reset. */
  revision: number;
  /** How many messages the lobby has had, as it last reported. */
  lobby: number;
  /** The task board's revision, as it last reported. */
  board: number;
  /** Credentials sealed with the app's credential key, and what anyone may see of them. */
  credentials: Partial<Record<AppKind, SavedCredential>>;
  credentialRequests: Record<string, CredentialRequest>;
  /** The user's MCP servers, and their credentials sealed with the app's credential key. */
  mcpServers: Record<string, McpServer>;
  mcpCredentials: Record<string, SavedCredential>;
  /** The generic webhook's API keys: what each is for, and where it sends. The secrets are derived, not stored. */
  hookKeys: Record<string, HookKey>;
};
type SavedCredential = CredentialInfo & {sealed: string};
const get = <K extends keyof State>(key: K) => restate.sharedState().get<State[K]>(key, stateJson);
const set = <K extends keyof State>(key: K, value: State[K]) => restate.state().set(key, value, stateJson);
function* update<K extends keyof State>(key: K, empty: State[K], change: (v: State[K]) => void) {
  const value = (yield* get(key)) ?? empty;
  change(value);
  set(key, value);
  if (VISIBLE.has(key)) yield* bump();
}
/** What `changes` and `settings` show: a write to any of these moves the revision. */
const VISIBLE = new Set<keyof State>([
  "mcpServers",
  "mcpCredentials",
  "credentials",
  "credentialRequests",
  "personas",
  "revisions",
  "approvals",
  "apps",
  "sinks",
  "triggers",
  "rules",
  "notes",
  "routines",
  "hookKeys",
]);

/** The team: the stored personas, and the built-ins next to them. */
function* team(): restate.Operation<Persona[]> {
  // Grants for apps the app no longer has (Email, Calendar, Slack) are dropped.
  const stored = Object.values((yield* get("personas")) ?? {}).map((p) => ({
    ...p,
    grants: p.grants.filter((g) => anyGrant.safeParse(g).success),
  }));
  return [...stored, ...BUILTINS.filter((b) => !stored.some((p) => p.id === b.id))];
}

/** Created personas can't take a built-in's or a view's ID. */
function checkId(id: string) {
  if (RESERVED.has(id)) throw new TerminalError(`${id} is taken: pick another ID.`);
}
function* bump() {
  set("revision", ((yield* get("revision")) ?? 0) + 1);
}

export const profile = restate.implement(profileContract, {
  handlers: {
    *unseal() {
      return yield* unsealAll();
    },
    *setup(input) {
      // Turns waiting on an approval get a no, instead of waiting forever.
      for (const card of Object.values((yield* get("approvals")) ?? {}))
        restate.invocation(card.invocationId).signal(card.signalName).resolve(false);
      // Old timers find their routine gone, or a new token, and do nothing.
      for (const key of ["routines", "triggers", "sinks", "approvals", "rules", "notes"] as const)
        restate.state().clear(key);
      set("facts", input.facts);
      set("personas", Object.fromEntries(input.personas.map((p) => [p.id, p])));
      set("apps", input.apps);
      set("sinks", Object.fromEntries(input.sinks.map((s) => [s.id, s])));
      set("triggers", Object.fromEntries(input.triggers.map((t) => [t.id, t])));
      yield* bump();
      if (!routinesOff()) for (const spec of input.routines) yield* schedule(spec);
    },
    *provision({name}) {
      if (yield* get("facts")) return false;
      const me = restate.handlerRequest().key!;
      set("facts", {name, timezone: "UTC", slackUser: ""});
      set("personas", {
        chief: {
          id: "chief",
          name: "Chief",
          role:
            `${name}'s chief of staff. Runs their day, and builds their team: when they want ` +
            "help with something no teammate covers, creates a persona for it.",
          grants: [],
          primary: true,
        },
      });
      set("apps", ["web"]);
      yield* bump();
      // Sample apps to try connectors on, and everyone into the lobby.
      inScope().sendClient(worldContract, me).seed(sampleWorld);
      inScope().sendClient(lobbyContract, me).welcome();
      return true;
    },
    *upsertPersona(p) {
      checkId(p.id);
      const isNew = !(yield* get("personas"))?.[p.id];
      yield* update("personas", {}, (all) => (all[p.id] = p));
      // A new persona joins the lobby. One way: the Profile never waits.
      if (isNew) inScope().sendClient(lobbyContract, restate.handlerRequest().key!).join({personaId: p.id});
    },
    *removePersona({id}) {
      checkId(id);
      yield* update("personas", {}, (all) => delete all[id]);
      yield* update("revisions", {}, (all) => delete all[id]);
      // Its routines and triggers go with it; their timers find nothing and stop.
      yield* update("routines", {}, (all) => {
        for (const [k, r] of Object.entries(all)) if (r.personaId === id) delete all[k];
      });
      yield* update("triggers", {}, (all) => {
        for (const [k, t] of Object.entries(all)) if (t.personaId === id) delete all[k];
      });
    },
    *connectApp({kind}) {
      yield* update("apps", [], (apps) => apps.includes(kind) || apps.push(kind));
    },
    *disconnectApp({kind}) {
      yield* update("apps", [], (apps) => {
        const i = apps.indexOf(kind);
        if (i >= 0) apps.splice(i, 1);
      });
    },
    *addSink(s) {
      yield* update("sinks", {}, (all) => (all[s.id] = s));
    },
    *removeSink({id}) {
      const had = Boolean((yield* get("sinks"))?.[id]);
      yield* update("sinks", {}, (all) => delete all[id]);
      return had;
    },
    *addTrigger(t) {
      yield* update("triggers", {}, (all) => (all[t.id] = t));
    },
    *removeTrigger({id}) {
      const had = Boolean((yield* get("triggers"))?.[id]);
      yield* update("triggers", {}, (all) => delete all[id]);
      return had;
    },

    *addHookKey({name, to}) {
      if (!hookKeys) throw new TerminalError("This app has no APP_SECRET: it can't make webhook keys.", {errorCode: 503});
      if (to && !(HOOK_PLACES as readonly string[]).includes(to) && !(yield* team()).some((p) => p.id === to))
        throw new TerminalError(`No persona ${to}: a key sends to a persona, ${HOOK_PLACES.join(" or ")}.`, {errorCode: 400});
      const keys = (yield* get("hookKeys")) ?? {};
      if (Object.keys(keys).length >= MAX_HOOK_KEYS)
        throw new TerminalError(`Up to ${MAX_HOOK_KEYS} webhook keys: remove one first.`, {errorCode: 400});
      const added: HookKey = {
        id: restate.rand().uuidv4().replaceAll("-", "").slice(0, 16),
        name: name.trim().slice(0, 60) || "Webhook",
        ...(to ? {to} : {}),
        createdAt: yield* restate.date().now(),
      };
      yield* update("hookKeys", {}, (all) => (all[added.id] = added));
      return added;
    },
    *removeHookKey({id}) {
      const had = Boolean((yield* get("hookKeys"))?.[id]);
      yield* update("hookKeys", {}, (all) => delete all[id]);
      return had;
    },
    *hookKey({id}) {
      return (yield* get("hookKeys"))?.[id] ?? null;
    },
    *hookSecret({id}) {
      if (!(yield* get("hookKeys"))?.[id]) throw new TerminalError(`No webhook key ${id}.`, {errorCode: 404});
      if (!hookKeys || !transport) throw new TerminalError("This app can't show webhook keys.", {errorCode: 503});
      // Derived, never stored; sealed for the UI server, so not even this
      // invocation's result holds it in the clear.
      const scope = (restate.handlerRequest() as {scope?: string}).scope!;
      return {sealed: transport.sealText({secret: hookKeys.make({scope, kid: id})})};
    },
    *setRule({tool, rule}) {
      yield* update("rules", {}, (all) => (all[tool] = rule));
    },

    *schedule(spec) {
      const routine = yield* schedule(spec);
      return {id: routine.id, nextAt: new Date(routine.nextAt).toISOString()};
    },
    *cancelSchedule({id, personaId}) {
      const routines = (yield* get("routines")) ?? {};
      // A persona may cancel only its own routines; the user, any.
      if (!routines[id] || (personaId && routines[id].personaId !== personaId))
        return {cancelled: false};
      delete routines[id];
      set("routines", routines);
      yield* bump();
      return {cancelled: true};
    },
    *runNow({id}) {
      const routine = (yield* get("routines"))?.[id];
      if (routine) yield* deliverRoutine(routine, yield* restate.date().now());
    },
    *fire({id, token}) {
      // Timers set before routines were turned off do nothing.
      if (routinesOff()) return;
      const routines = (yield* get("routines")) ?? {};
      const routine = routines[id];
      // Cancelled or replaced since this timer was set.
      if (!routine || routine.token !== token) return;
      yield* deliverRoutine(routine, routine.nextAt);
      if ("once" in routine.when) delete routines[id];
      else {
        const now = yield* restate.date().now();
        routine.nextAt = nextTime(routine.when, Math.max(now, routine.nextAt));
        arm(routine, now);
      }
      set("routines", routines);
      yield* bump();
    },

    *requestCredential(request) {
      const now = yield* restate.date().now();
      yield* update("credentialRequests", {}, (all) => (all[request.code] = {...request, expiresAt: now + APPROVAL_TTL_MS}));
      inScope()
        .sendClient(profileContract, restate.handlerRequest().key!)
        .expireCredentialRequest({code: request.code}, SendOpts.from({delay: {milliseconds: APPROVAL_TTL_MS}}));
      yield* publish({
        personaId: request.personaId,
        kind: "decision",
        text: `Waiting for your ${(yield* targetInfo(request.connector)).name} credential, in the app: ${request.reason}`,
      });
    },
    *saveCredential({connector, wrapped, via}) {
      if (!CONNECTORS[connector]?.credential) throw new TerminalError(`${connector} takes no credential.`);
      const fields = unwrap(wrapped);
      const secret = Object.values(fields).find((v) => typeof v === "string" && v.length > 0);
      const saved = yield* reseal(fields, via, secret, CONNECTORS[connector].credential?.kinds);
      // Sealing is deterministic: equal bytes are the same credential again.
      const before = (yield* get("credentials"))?.[connector];
      if (before) saved.same = before.sealed === saved.sealed;
      yield* update("credentials", {}, (all) => (all[connector] = saved));
      // Saving it connects the app, and answers whoever was waiting for it.
      yield* update("apps", [], (apps) => apps.includes(connector) || apps.push(connector));
      yield* settleCredentialRequests((r) => r.connector === connector, "saved");
      yield* publish({kind: "update", text: `${CONNECTORS[connector].name} credential saved: ${describeCredential(saved)}.`});
      return shown(saved);
    },
    *cancelCredentialRequest({code}) {
      yield* settleCredentialRequests((r) => r.code === code, "cancelled");
    },
    *expireCredentialRequest({code}) {
      yield* settleCredentialRequests((r) => r.code === code, "expired");
    },
    *closeCredentialRequest({code}) {
      yield* update("credentialRequests", {}, (all) => delete all[code]);
    },
    *forgetCredential({connector}) {
      const had = Boolean((yield* get("credentials"))?.[connector]);
      yield* update("credentials", {}, (all) => delete all[connector]);
      return had;
    },
    *credential({connector}) {
      const saved = (yield* get("credentials"))?.[connector];
      return saved ? {sealed: saved.sealed} : null;
    },

    *addMcpServer(server) {
      const added: McpServer = {...server, addedAt: yield* restate.date().now()};
      yield* update("mcpServers", {}, (all) => (all[server.id] = added));
      return added;
    },
    *setMcpReadOnly({id, readOnly}) {
      yield* update("mcpServers", {}, (all) => {
        if (all[id]) all[id] = {...all[id], readOnly};
      });
    },
    *removeMcpServer({id}) {
      const had = Boolean((yield* get("mcpServers"))?.[id]);
      yield* update("mcpServers", {}, (all) => delete all[id]);
      yield* update("mcpCredentials", {}, (all) => delete all[id]);
      // No persona keeps a grant to a server that's gone.
      yield* update("personas", {}, (all) => {
        for (const p of Object.values(all)) p.grants = p.grants.filter((g) => g !== `mcp:${id}`);
      });
      return had;
    },
    *saveMcpCredential({id, wrapped, via}) {
      if (!(yield* get("mcpServers"))?.[id]) throw new TerminalError(`No MCP server ${id}.`);
      const fields = unwrap(wrapped);
      const saved = yield* reseal(fields, via, String(fields.accessToken ?? fields.token ?? ""));
      yield* update("mcpCredentials", {}, (all) => (all[id] = saved));
      yield* settleCredentialRequests((r) => r.connector === `mcp:${id}`, "saved");
      const name = (yield* get("mcpServers"))?.[id]?.name ?? id;
      yield* publish({kind: "update", text: `${name} connected (…${saved.hint}).`});
      return shown(saved);
    },
    *storeMcpToken({id, sealed}) {
      yield* update("mcpCredentials", {}, (all) => {
        if (all[id]) all[id] = {...all[id], sealed};
      });
    },
    *forgetMcpCredential({id}) {
      const had = Boolean((yield* get("mcpCredentials"))?.[id]);
      yield* update("mcpCredentials", {}, (all) => delete all[id]);
      return had;
    },
    *mcpCredential({id}) {
      const saved = (yield* get("mcpCredentials"))?.[id];
      return saved ? {sealed: saved.sealed, via: saved.via} : null;
    },

    *boardChanged({revision}) {
      if (revision <= ((yield* get("board")) ?? 0)) return;
      set("board", revision);
      yield* bump();
    },
    *lobbyChanged({messages}) {
      if (messages <= ((yield* get("lobby")) ?? 0)) return;
      set("lobby", messages);
      yield* bump();
    },
    *changed({personaId, ...change}) {
      yield* update("revisions", {}, (all) => {
        // Reports can arrive out of order: keep the newest.
        if (change.revision > (all[personaId]?.revision ?? 0)) all[personaId] = change;
      });
    },

    *ingest(event) {
      const facts = yield* get("facts");
      // An answer to an approval card, in any connected chat. Only the owner's counts.
      const answer = parseAnswer(event.text);
      if (answer && facts) {
        yield* decide(answer.code, answer.choice, event.actor ?? "");
        return;
      }
      const where = event.channel ? ` in #${event.channel}` : "";
      for (const t of Object.values((yield* get("triggers")) ?? {})) {
        if (t.source !== event.source) continue;
        if (t.channel && t.channel !== event.channel) continue;
        if (t.phrase && !event.text.toLowerCase().includes(t.phrase.toLowerCase())) continue;
        send(t.personaId, {
          id: `${event.id}:${t.id}`,
          kind: "event",
          text: `[${event.source}${where} from ${event.actor ?? "someone"}] ${event.text}\n${t.instruction}`.trim(),
        });
        yield* publish({personaId: t.personaId, kind: "event", text: event.text});
      }
    },
    *publish(entry) {
      yield* publish(entry);
    },

    *openApproval(request) {
      // A saved "always allow" skips the card.
      if ((yield* get("rules"))?.[request.tool] === "allow") return {allowed: true as const};
      const {code} = request;
      const now = yield* restate.date().now();
      const card: Card = {...request, expiresAt: now + APPROVAL_TTL_MS};
      yield* update("approvals", {}, (all) => (all[code] = card));
      inScope()
        .sendClient(profileContract, restate.handlerRequest().key!)
        .expireApproval({code}, SendOpts.from({delay: {milliseconds: APPROVAL_TTL_MS}}));
      yield* publish({
        personaId: request.personaId,
        kind: "decision",
        code,
        thread: request.thread,
        text:
          `May I run ${request.tool}? ${JSON.stringify(request.input)}\n` +
          `Reply "allow ${code}", "always ${code}" or "deny ${code}".`,
      });
      return {code};
    },
    *decide({code, choice, by}) {
      return yield* decide(code, choice, by);
    },
    *expireApproval({code}) {
      const card = (yield* get("approvals"))?.[code];
      if (!card) return;
      restate.invocation(card.invocationId).signal(card.signalName).resolve(false);
      yield* update("approvals", {}, (all) => delete all[code]);
      yield* publish({
        personaId: card.personaId,
        kind: "expired",
        thread: card.thread,
        text: `No answer on ${code}.`,
      });
    },
    *closeApproval({code}) {
      yield* update("approvals", {}, (all) => delete all[code]);
    },

    *note({key, note}) {
      const notes = (yield* get("notes")) ?? {};
      const result = checkNote(notes, key, note);
      if (note === undefined) delete notes[key];
      else notes[key] = note;
      set("notes", notes);
      yield* bump();
      return result;
    },

    *snapshot() {
      return {
        facts: (yield* get("facts")) ?? {name: "", timezone: "UTC" as const, slackUser: ""},
        personas: yield* team(),
        apps: (yield* get("apps")) ?? [],
        notes: (yield* get("notes")) ?? {},
        credentials: Object.keys((yield* get("credentials")) ?? {}) as AppKind[],
        mcpServers: Object.values((yield* get("mcpServers")) ?? {}),
        recent: (yield* get("recent")) ?? [],
      };
    },
    *changes() {
      const revisions = (yield* get("revisions")) ?? {};
      return {
        revision: (yield* get("revision")) ?? 0,
        personas: (yield* team()).map(({id, name, primary}) => ({
          id,
          name,
          primary,
          ...revisions[id],
        })),
        approvals: Object.values((yield* get("approvals")) ?? {}),
        lastFeed: (yield* get("feed/meta"))?.lastId,
        lobby: (yield* get("lobby")) ?? 0,
        board: (yield* get("board")) ?? 0,
        credentialRequests: yield* shownRequests(),
      };
    },
    *settings() {
      const personas = yield* team();
      const apps = (yield* get("apps")) ?? [];
      const creds = (yield* get("credentials")) ?? {};
      const mcpCreds = (yield* get("mcpCredentials")) ?? {};
      return {
        facts: (yield* get("facts")) ?? {name: "", timezone: "UTC" as const, slackUser: ""},
        personas,
        connectors: Object.entries(CONNECTORS).map(([kind, c]) => {
          const saved = creds[kind as AppKind];
          return {
            kind: kind as AppKind,
            name: c.name,
            does: c.does,
            connected: apps.includes(kind as AppKind),
            usedBy: personas.filter((p) => p.grants.includes(kind as AppKind)).map((p) => p.id),
            ...(saved ? {credential: shown(saved)} : {}),
            ...(c.credential ? {fields: c.credential.fields, help: c.credential.help} : {}),
          };
        }),
        sinks: Object.values((yield* get("sinks")) ?? {}),
        triggers: Object.values((yield* get("triggers")) ?? {}),
        rules: (yield* get("rules")) ?? {},
        notes: (yield* get("notes")) ?? {},
        mcpServers: Object.values((yield* get("mcpServers")) ?? {}).map((m) => {
          const saved = mcpCreds[m.id];
          return {
            ...m,
            ...(saved ? {credential: shown(saved)} : {}),
            usedBy: personas.filter((p) => p.grants.includes(`mcp:${m.id}`)).map((p) => p.id),
          };
        }),
        routines: yield* routinesShown(),
        hooks: {
          keys: Object.values((yield* get("hookKeys")) ?? {}),
          ...(process.env.HOOK_URL ? {url: process.env.HOOK_URL} : {}),
        },
      };
    },
    *feed(input) {
      return yield* readFeed(input?.limit ?? FEED_SIZE);
    },
    *schedules() {
      return yield* routinesShown();
    },
    *approvals() {
      return Object.values((yield* get("approvals")) ?? {});
    },
    *usage() {
      return (yield* get("usage")) ?? {};
    },
  },
  options: {
    // Only the small keys come with every call; the feed's chunks load when read.
    state: {preload: PRELOAD},
    handlers: {
      snapshot: {shared: true},
      changes: {shared: true},
      settings: {shared: true},
      credential: {shared: true},
      mcpCredential: {shared: true},
      hookKey: {shared: true},
      hookSecret: {shared: true},
      feed: {shared: true},
      schedules: {shared: true},
      approvals: {shared: true},
      usage: {shared: true},
    },
  },
});

/**
 * NO_ROUTINES=1: nothing runs on a timer, so personas act only when asked
 * (chat, Slack, webhooks). For a shared deployment that spends a model key.
 */
const routinesOff = () => process.env.NO_ROUTINES === "1";

/** Creates or replaces a routine, and sets its timer. */
function* schedule(spec: RoutineSpec): restate.Operation<Routine> {
  if (routinesOff())
    throw new TerminalError(
      "Routines and follow-ups are off here: personas act only when the user asks.",
    );
  const now = yield* restate.date().now();
  const routine: Routine = {
    id: spec.id ?? `r-${restate.rand().uuidv4().slice(0, 8)}`,
    personaId: spec.personaId,
    instruction: spec.instruction,
    when: spec.when,
    // A new token retires the old timer, if this replaces a routine.
    token: restate.rand().uuidv4(),
    nextAt: nextTime(spec.when, now),
  };
  yield* update("routines", {}, (all) => (all[routine.id] = routine));
  arm(routine, now);
  return routine;
}

/** The timer is a delayed message to this same profile: no process waits for it. */
function arm(routine: Routine, now: number) {
  inScope()
    .sendClient(profileContract, restate.handlerRequest().key!)
    .fire(
      {id: routine.id, token: routine.token},
      SendOpts.from({delay: {milliseconds: Math.max(0, routine.nextAt - now)}}),
    );
}

function* deliverRoutine(routine: Routine, at: number): restate.Operation<void> {
  send(routine.personaId, {id: `${routine.id}@${at}`, kind: "routine", text: routine.instruction});
  yield* publish({personaId: routine.personaId, kind: "routine", text: routine.instruction});
}

/** One way: the profile never waits for a persona. */
function send(personaId: string, work: Work) {
  inScope()
    .sendClient(personaContract, personaKey(personaId))
    .deliver(work, SendOpts.from({idempotencyKey: work.id}));
}

/** The credential requests as the app shows them: never the signal to answer them. */
function* shownRequests() {
  const out = [];
  for (const {invocationId: _, signalName: __, ...r} of Object.values((yield* get("credentialRequests")) ?? {}))
    out.push({...r, ...(yield* targetInfo(r.connector))});
  return out;
}

/** What the credential dialog shows for a connector or an MCP server. */
function* targetInfo(
  target: CredentialTarget,
): restate.Operation<{name: string; fields: CredentialField[]; help: string; oauth?: boolean}> {
  if (target.startsWith("mcp:")) {
    const server = (yield* get("mcpServers"))?.[target.slice(4)];
    return {
      name: server?.name ?? target.slice(4),
      oauth: server?.auth === "oauth",
      fields: [{key: "token", label: "Access token or API key", secret: true}],
      help:
        server?.auth === "oauth"
          ? "Sign in with the button, or paste a token if the service gave you one."
          : "A token or API key from the service's settings.",
    };
  }
  const c = CONNECTORS[target as AppKind];
  return {name: c.name, fields: c.credential?.fields ?? [], help: c.credential?.help ?? ""};
}

/** The routines, with their next run readable. */
function* routinesShown() {
  return Object.values((yield* get("routines")) ?? {}).map((r) => ({...r, next: new Date(r.nextAt).toISOString()}));
}

/** What the transport key wrapped, opened in memory only. */
function unwrap(wrapped: string): Record<string, unknown> {
  if (!transport || !credentials)
    throw new TerminalError("Credentials need APP_SECRET and CREDENTIALS_TRANSPORT_KEY on the app.");
  try {
    return transport.openText<Record<string, unknown>>(wrapped);
  } catch {
    throw new TerminalError("The credential couldn't be opened: was it wrapped with this app's transport key?", {
      errorCode: 400,
    });
  }
}

/** Seals a credential again, with the key only this app has, next to what anyone may see of it. */
function* reseal(
  fields: Record<string, unknown>,
  via: CredentialInfo["via"],
  secret: unknown,
  kinds?: Record<string, string>,
): restate.Operation<SavedCredential> {
  if (typeof secret !== "string" || !secret) throw new TerminalError("Empty credential.", {errorCode: 400});
  // The longest matching prefix: what kind of token it is, never any of the token itself.
  const prefix = Object.keys(kinds ?? {})
    .filter((p) => secret.startsWith(p))
    .sort((a, b) => b.length - a.length)[0];
  return {
    via,
    hint: secret.slice(-4),
    savedAt: yield* restate.date().now(),
    ...(prefix ? {kind: kinds![prefix]} : {}),
    sealed: credentials!.sealText(fields),
  };
}

/** A saved credential without the sealed secret. */
const shown = ({via, hint, savedAt, kind, same}: SavedCredential): CredentialInfo => ({
  via,
  hint,
  savedAt,
  ...(kind ? {kind} : {}),
  ...(same !== undefined ? {same} : {}),
});

/** Tells each waiting persona what became of its request, and closes it. */
function* settleCredentialRequests(match: (r: CredentialRequest) => boolean, outcome: CredentialOutcome) {
  const all = (yield* get("credentialRequests")) ?? {};
  const settled = Object.values(all).filter(match);
  if (!settled.length) return;
  for (const r of settled) restate.invocation(r.invocationId).signal(r.signalName).resolve(outcome);
  yield* update("credentialRequests", {}, (current) => {
    for (const r of settled) delete current[r.code];
  });
}

/** Answers a card. `by` is the Slack user who answered; without it, the owner's own app. */
function* decide(code: string, choice: Choice, by?: string): restate.Operation<string> {
  const card = (yield* get("approvals"))?.[code];
  if (!card) return `Nothing waits for ${code}: it was answered or it expired.`;
  const facts = yield* get("facts");
  if (by !== undefined && by !== facts?.slackUser) {
    const text = `Only ${facts?.name ?? "the owner"} can answer ${code}; it still waits.`;
    if (card.thread)
      inScope()
        .sendClient(outboxContract)
        .post({channel: card.thread.channel, threadTs: card.thread.ts, text});
    return text;
  }
  const approved = choice !== "deny";
  restate.invocation(card.invocationId).signal(card.signalName).resolve(approved);
  yield* update("approvals", {}, (all) => delete all[code]);
  if (choice === "always") yield* update("rules", {}, (all) => (all[card.tool] = "allow"));
  const kind = approved ? "approved" : "denied";
  const always = choice === "always" ? `; ${card.tool} is always allowed from now on` : "";
  yield* publish({
    personaId: card.personaId,
    kind,
    thread: card.thread,
    text: `${card.tool} ${kind}${always}.`,
  });
  return `${kind}${always}`;
}

/** Adds to the feed and hands the entry to each sink that wants its kind. */
function* publish(input: Omit<FeedEntry, "id" | "at"> & {tokens?: number}) {
  const {tokens, ...rest} = input;
  const entry: FeedEntry = {
    ...rest,
    id: restate.rand().uuidv4(),
    at: yield* restate.date().now(),
  };
  yield* appendFeed(entry);
  if (tokens && entry.personaId)
    yield* update("usage", {}, (u) => (u[entry.personaId!] = (u[entry.personaId!] ?? 0) + tokens));
  // Work in a Slack thread: its cards and their outcomes go to the thread. The
  // thread posts its own answers; only cards also reach the sinks, because only
  // the owner can answer them, and the owner may not be in the thread.
  if (entry.thread && THREAD_KINDS.has(entry.kind)) {
    const sink: Sink = {id: "thread", kind: "slack", target: entry.thread.channel, routes: []};
    inScope()
      .sendClient(outboxContract)
      .deliver({sink, entry}, SendOpts.from({idempotencyKey: `${entry.id}:thread`}));
  }
  if (entry.thread && entry.kind !== "decision") return;
  const route = routeOf(entry.kind);
  for (const sink of Object.values((yield* get("sinks")) ?? {}))
    if (route && sink.routes.includes(route))
      inScope()
        .sendClient(outboxContract)
        .deliver(
          {sink, entry: {...entry, thread: undefined}},
          SendOpts.from({idempotencyKey: `${entry.id}:${sink.id}`}),
        );
}

const THREAD_KINDS = new Set<FeedEntry["kind"]>(["decision", "approved", "denied", "expired"]);

/** Which sink route an entry takes; other kinds, such as quiet runs, stay in the feed. */
function routeOf(kind: FeedEntry["kind"]): Sink["routes"][number] | undefined {
  if (kind === "decision" || kind === "update") return kind;
  if (kind === "done" || kind === "failed") return "done";
  return undefined;
}
