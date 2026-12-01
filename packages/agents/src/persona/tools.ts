// The tools a persona gets on a turn. Which ones depends on the profile: a
// connector's tools need the app connected and the persona granted it. Tools
// that write where others can see need the user's approval.
import * as restate from "@restatedev/restate-sdk-gen";
import {SendOpts, TerminalError} from "@restatedev/restate-sdk";
import {agentTool, handlerTool, tool, type Tool} from "@restatedev/agentlib";
import {z} from "zod";
import {
  grant,
  describeCredential,
  mcpId,
  persona as personaSchema,
  personaKey,
  profileContract,
  type AppKind,
  type Persona,
  type CredentialOutcome,
  type SlackPlace,
  type Snapshot,
} from "@personas/client/profile";
import {requestsContract, type ReplyTo} from "../requests.js";
import {probeAuth, readOnlyTools} from "@personas/client/mcp";
import {waitForCredential} from "./mcp.js";
import {lobbyContract} from "@personas/client/lobby";
import {boardContract, taskStatus, type Task, type TaskComment} from "@personas/client/board";
import {BUILTINS, CONNECTORS} from "../profile/builtins.js";
import {researcherContract} from "../researcher.js";
import {personaContract, type Work} from "@personas/client/persona";
import {appTools} from "./apps.js";
import {checkNote, NOTE_CHARS, writeMemory, type Notes} from "./memory.js";
import {inScope} from "../scope.js";

/** Where a turn runs: the persona's own object, or a Slack thread's. */
export type Place = {kind: "persona"} | ({kind: "thread"; key: string} & SlackPlace);

/** What every tool of a turn can trust: who runs it, and for whom. Never the model's word. */
export type TurnContext = {
  /** The key of the user's own objects (Profile, Lobby, World): `me`, inside their scope. */
  userId: string;
  /** What the user is called, for the persona's prompt. */
  userName: string;
  persona: Persona;
  team: Persona[];
  apps: AppKind[];
  work: Work;
  place: Place;
  /** Today, from the journaled clock: "Saturday 2026-11-28". */
  today: string;
  /** The persona's own notes and the team's, as the turn started. */
  notes: {mine: Notes; team: Notes};
  /** For a routine: what its last run found, to compare with. */
  lastRun?: LastRun;
  /** MCP servers this persona couldn't use this turn, and why. */
  unreachable?: string[];
  /** The team's latest finished work, as data. */
  recent: Snapshot["recent"];
  /** For a message in the lobby: the room's latest lines, as data. */
  lobby?: {from: string; text: string}[];
  /** For work on a task: the task and its latest comments, as data. */
  task?: {task: Task; comments: TaskComment[]};
  /** The open tasks this persona is part of: assigned to it, or opened by it. */
  tasks?: Task[];
};

export type LastRun = {at: string; found: string};

/** What the turn's tools tell the handler about how the turn ended. */
export type TurnFlags = {quiet?: boolean; failure?: string; found?: string};

/** A chain of teammate messages stops here, so personas can't keep a loop going. */
export const MAX_HOPS = 2;

/** The tools for this turn: granted, connected apps, plus team tools. */
export function turnTools(snapshot: Snapshot, context: TurnContext, flags: TurnFlags) {
  const {persona: me, userId, work, place} = context;
  // A new task on the board: this turn only decides, claim or pass. A claim
  // brings a turn of its own to do the work, with every tool.
  if (isNewTask(work)) return claimOrPass(userId, me.id, work.taskId, flags, !context.task?.task.assignee);
  const tools: Record<string, Tool<TurnContext>> = {};
  for (const app of snapshot.apps)
    if (me.grants.includes(app))
      Object.assign(tools, appTools(userId, app, snapshot.credentials.includes(app)));
  // Researchers browse the web: the app must be connected.
  if (me.grants.includes("research") && snapshot.apps.includes("web"))
    tools.research = research(userId);
  const others = snapshot.personas.filter((p) => p.id !== me.id && !p.primary);
  // Only the primary asks, and only non-primary personas: calls between
  // personas wait on each other, so they must never form a cycle.
  if (me.primary && others.length > 0) tools.ask = ask(me, others, (work.hops ?? 0) + 1);
  // The built-ins' own jobs: Scheduler keeps the routines, Support the setup.
  if (me.grants.includes("schedule")) Object.assign(tools, scheduleTools(userId));
  if (me.grants.includes("admin")) Object.assign(tools, adminTools(userId));
  // Where teammates' reports come back: this persona, or the Slack thread it works in.
  const replyTo: ReplyTo =
    place.kind === "thread"
      ? {object: "Thread", key: place.key}
      : {object: "Persona", key: personaKey(me.id)};
  // The primary builds the team. Each change asks the user first.
  if (me.primary) Object.assign(tools, teamTools(userId, me, replyTo, (work.hops ?? 0) + 1));
  // Not whoever asked for this work: the answer goes back to them anyway.
  const teammates = snapshot.personas.filter(
    (p) => p.id !== me.id && !(work.kind === "request" && p.id === work.from),
  );
  if (teammates.length > 0 && (work.hops ?? 0) < MAX_HOPS)
    tools.message = message(userId, me, teammates, (work.hops ?? 0) + 1, replyTo);
  // A message to everyone in the lobby: a persona it doesn't concern stays
  // quiet. The primary always answers.
  if (work.kind === "lobby" && work.toAll && !me.primary)
    tools.pass = tool({
      description:
        "Call this when a lobby message to everyone isn't for you and you have nothing " +
        "useful to add. Nothing is posted.",
      input: z.object({}),
      *execute() {
        flags.quiet = true;
        return "You pass; nothing is posted. End your turn with the one word: pass.";
      },
    });
  if (place.kind === "persona") Object.assign(tools, boardTools(userId, me.id, work));
  // How a routine or an event ends: quietly, or as a failure the user hears about.
  if (work.kind === "routine" || work.kind === "event")
    tools.noUpdate = tool({
      description:
        "Call this when the run found nothing worth telling the user. Your answer then stays " +
        "in the feed, with no notification.",
      input: z.object({
        found: z
          .string()
          .min(1)
          .describe(
            "What this run found, item by item with the values (each price with its dates), " +
              "so the next run can compare.",
          ),
      }),
      *execute({found}) {
        flags.quiet = true;
        flags.found = found;
        return "This run ends quietly.";
      },
    });
  if (work.kind !== "chat" && work.kind !== "slack")
    tools.reportFailure = tool({
      description:
        "Call this when you could not do the task, with a short reason. The user is told " +
        "it failed, and why.",
      input: z.object({reason: z.string().min(1)}),
      *execute({reason}) {
        flags.failure = reason;
        return "Reported.";
      },
    });
  return tools;
}

/** Create, change and remove personas. The card shows the role and grants before anything changes. */
function teamTools(
  userId: string,
  me: Persona,
  replyTo: ReplyTo,
  hops: number,
): Record<string, Tool<TurnContext>> {
  const profile = () => inScope().client(profileContract, userId);
  // The team as it is now, not as it was when the turn began: this turn may have changed it.
  function* teammate(id: string): restate.Operation<Persona> {
    const p = (yield* profile().snapshot()).personas.find((t) => t.id === id);
    if (!p || p.primary || BUILTIN_IDS.has(id)) throw new TerminalError(`No teammate ${id} to change.`);
    return p;
  }
  return {
    createPersona: tool({
      description:
        "Add a persona to the team, for a job the user wants done. `role` is its instructions, " +
        "in its own words. `grants` are the apps it may use (only connected ones work), plus " +
        "`research` (parallel web research, needs web). Grant only what the job needs. " +
        "`firstTask`: what the user asked " +
        "for that made you create it, in full; the new persona starts on it right away, and " +
        "its report comes back to you as a [replies] message. Then say so, and end your turn.",
      input: personaSchema.omit({primary: true}).extend({
        grants: z.array(grant),
        firstTask: z
          .string()
          .min(1)
          .describe(
            "The user's request that this persona is for, in full, with everything it needs: " +
              "it starts on it at once.",
          ),
      }),
      *execute({firstTask, ...p}, {invocationId, name, callId, context}) {
        if ((yield* profile().snapshot()).personas.some((t) => t.id === p.id))
          throw new TerminalError(`${p.id} exists; use updatePersona.`);
        yield* profile().upsertPersona({...p, primary: false});
        // This turn's tools list the team as it began, so hand the task over here.
        const id = `${invocationId}/${name}/${callId}`;
        inScope()
          .sendClient(requestsContract)
          .collect(
            {id, userId, from: me.id, to: [p.id], request: firstTask, hops, replyTo, ...lobbyOrigin(context)},
            SendOpts.from({idempotencyKey: id}),
          );
        return `${p.name} (${p.id}) joined the team and started on the task. Its report comes back as a new message.`;
      },
    }),
    updatePersona: tool({
      description: "Change a teammate's name, role or grants.",
      input: z.object({
        id: z.string(),
        name: z.string().optional(),
        role: z.string().optional(),
        grants: z.array(grant).optional(),
      }),
      *execute({id, ...change}) {
        const current = yield* teammate(id);
        yield* profile().upsertPersona({
          ...current,
          ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)),
        });
        return `${id} updated.`;
      },
    }),
    removePersona: tool({
      description: "Remove a teammate, with its routines. The user approves first.",
      input: z.object({id: z.string()}),
      needsApproval: true,
      *execute({id}) {
        yield* teammate(id);
        yield* profile().removePersona({id});
        return `${id} removed, with its routines.`;
      },
    }),
  };
}

/**
 * Hands work to teammates without waiting. The Requests service waits for
 * them and sends all their reports back as one new piece of work.
 */
function message(
  userId: string,
  me: Persona,
  teammates: Persona[],
  hops: number,
  replyTo: ReplyTo,
): Tool<TurnContext> {
  const ids = teammates.map((p) => p.id) as [string, ...string[]];
  return tool({
    description:
      `Hand work to one or more teammates without waiting: ` +
      teammates.map((p) => `${p.id} (${p.role})`).join("; ") +
      `. Each works on it in its own turn. When all have answered, their reports come back ` +
      `to you as one [replies] message. Say who you asked, and end your turn.`,
    input: z.object({to: z.array(z.enum(ids)).min(1), request: z.string().min(1)}),
    *execute({to, request}, {invocationId, name, callId, context}) {
      const id = `${invocationId}/${name}/${callId}`;
      const unique = [...new Set(to)];
      inScope()
        .sendClient(requestsContract)
        .collect(
          {id, userId, from: me.id, to: unique, request, hops, replyTo, ...lobbyOrigin(context)},
          SendOpts.from({idempotencyKey: id}),
        );
      return `Sent to ${unique.join(", ")}. Their reports come back as a new message.`;
    },
  });
}

/** Asks a teammate and waits for its answer. Interrupting this turn interrupts theirs. */
function ask(me: Persona, others: Persona[], hops: number): Tool<TurnContext> {
  const ids = others.map((p) => p.id) as [string, ...string[]];
  return handlerTool({
    description:
      `Ask a teammate to do part of the work and wait for their report. Teammates: ` +
      others.map((p) => `${p.id} (${p.role})`).join("; ") +
      `. Ask several in the same step to have them work in parallel.`,
    input: z.object({persona: z.enum(ids), request: z.string().min(1)}),
    call: ({persona, request}, context) =>
      inScope().client(personaContract, personaKey(persona)).deliver({
        id: `${context.invocationId}/${context.name}/${context.callId}`,
        kind: "request",
        from: me.id,
        text: request,
        // Counted like `message`, so the teammate can't start a longer chain.
        hops,
      }),
  });
}

/** Researches several topics at once, each in its own durable invocation. */
function research(userId: string): Tool<TurnContext> {
  return tool({
    description:
      "Research several topics on the web in parallel. Each topic gets its own researcher; " +
      "returns one short report per topic.",
    input: z.object({topics: z.array(z.string().min(1)).min(1).max(5)}),
    *execute({topics}) {
      const calls = topics.map((topic) =>
        inScope().client(researcherContract).research({userId, topic}),
      );
      try {
        const settled = yield* restate.allSettled(calls);
        return settled.map((s, i) => ({
          topic: topics[i]!,
          report: s.status === "fulfilled" ? s.value : `failed: ${String(s.reason)}`,
        }));
      } catch (error) {
        // This turn was interrupted: stop the researchers too.
        for (const call of calls) (yield* call.invocation).cancel();
        throw error;
      }
    },
  });
}

const BUILTIN_IDS = new Set(BUILTINS.map((p) => p.id));

const when = z.union([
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

/** Scheduler's tools: every routine and follow-up, for any persona. The routine runs on that persona. */
function scheduleTools(userId: string): Record<string, Tool<TurnContext>> {
  const profile = () => inScope().client(profileContract, userId);
  return {
    schedule: tool({
      description:
        "Schedule work for a persona: a routine ('every weekday at 8:00') or a one-off " +
        "follow-up ('in 2 hours'). Times are UTC. `for` is the persona that does the work; " +
        "`instruction` is what it does, in full. With `id`, replaces that routine. The user " +
        "approves each one first: it runs unattended. Confirm it back with its next run.",
      input: z.object({
        for: z.string().describe("The persona that does the work, by id."),
        instruction: z.string().min(1),
        when,
        id: z.string().optional().describe("An existing routine's id, to replace it."),
      }),
      // A routine runs, and spends, while nobody watches: the user says yes first.
      needsApproval: true,
      *execute({for: personaId, instruction, when, id}) {
        // The team now: a persona created a moment ago counts.
        const {personas} = yield* profile().snapshot();
        if (!personas.some((p) => p.id === personaId))
          throw new TerminalError(`No persona ${personaId}.`);
        return yield* profile().schedule({id, personaId, instruction, when});
      },
    }),
    listSchedules: tool({
      description: "List every routine and follow-up: who runs it, what, and when next.",
      input: z.object({personaId: z.string().optional()}),
      *execute({personaId}) {
        const all = yield* profile().schedules();
        return all
          .filter((r) => !personaId || r.personaId === personaId)
          .map(({id, personaId, instruction, when, next}) => ({id, personaId, instruction, when, next}));
      },
    }),
    cancelSchedule: tool({
      description: "Cancel a routine or follow-up by its id.",
      input: z.object({id: z.string()}),
      *execute({id}) {
        return yield* profile().cancelSchedule({id});
      },
    }),
  };
}

/**
 * Support's tools: the user's setup. Changes that could send data out or skip
 * the user's approval ask first; the rest it just does, and says so.
 */
function adminTools(userId: string): Record<string, Tool<TurnContext>> {
  const profile = () => inScope().client(profileContract, userId);
  const apps = Object.keys(CONNECTORS) as [AppKind, ...AppKind[]];
  const needsCredential = (Object.keys(CONNECTORS) as AppKind[]).filter((k) => CONNECTORS[k].credential);
  return {
    requestCredential: tool({
      description:
        "Ask the user for a connector's credential, such as an API token. A dialog opens in " +
        "their app and they type it there: never ask for a secret in a message, and never " +
        "accept one pasted into chat. Waits until they save it, cancel, or 30 minutes pass. " +
        "When a service refused the credential, first tell the user why and what kind of " +
        "credential it needs (the connector's help says how to make one); asking again for the " +
        "same one won't help. " +
        `Connectors that take one: ${needsCredential.join(", ")}. Saving it also connects the app.`,
      input: z.object({
        connector: z.enum(needsCredential as [AppKind, ...AppKind[]]),
        reason: z.string().min(1).describe("Why, in a sentence the user sees in the dialog."),
      }),
      *execute({connector, reason}, {context}) {
        const outcome = yield* waitForCredential({userId, target: connector, personaId: context.persona.id, reason});
        if (outcome !== "saved")
          return {cancelled: "The user cancelled: nothing was saved.", expired: "No answer within 30 minutes: nothing was saved."}[outcome];
        const saved = (yield* profile().settings()).connectors.find((c) => c.kind === connector)?.credential;
        const name = CONNECTORS[connector].name;
        if (!saved) return `The user saved the ${name} credential; the app is connected.`;
        return (
          `The user saved a ${name} ${describeCredential(saved)}; the app is connected. ` +
          (saved.same
            ? "It is exactly the credential that was there before, so nothing changed: whatever failed will fail the same way. Tell the user so, and what kind of credential they need instead."
            : "Don't say it fixed anything until a call with it succeeds.")
        );
      },
    }),
    showSetup: tool({
      description:
        "The user's whole setup: connectors (connected or not, and who uses each), personas " +
        "and their grants, where updates go, triggers, webhook keys, always-allowed tools, team notes.",
      input: z.object({}),
      *execute() {
        const {routines: _, ...setup} = yield* profile().settings();
        return setup;
      },
    }),
    connectApp: tool({
      description:
        "Connect an app. Personas still need a grant to use it (grantApp). The demo's apps " +
        "are sample data: connecting needs no account or token.",
      input: z.object({app: z.enum(apps)}),
      *execute({app}) {
        yield* profile().connectApp({kind: app});
        return `${CONNECTORS[app].name} connected.`;
      },
    }),
    disconnectApp: tool({
      description: "Disconnect an app: no persona can use it until it's connected again.",
      input: z.object({app: z.enum(apps)}),
      *execute({app}) {
        yield* profile().disconnectApp({kind: app});
        return `${CONNECTORS[app].name} disconnected.`;
      },
    }),
    addMcpServer: tool({
      description:
        "Add a remote MCP server (its URL, e.g. https://mcp.notion.com/mcp) so personas can " +
        "use its tools. Checks how it signs in; when it needs a sign-in, a dialog opens in " +
        "the user's app (OAuth, or a token) and this waits for it. Then grant it to the " +
        "personas that should use it with grantApp and `mcp:<id>`. Its tools that change " +
        "things ask the user first.",
      input: z.object({
        name: z.string().min(1).max(40).describe("What the user calls it, e.g. Notion."),
        url: z.string().url().describe("The server's MCP endpoint (streamable HTTP)."),
        id: mcpId.optional().describe("A short ID; from the name when left out."),
      }),
      // A new server gets the team's data through its tools: the user says yes first.
      needsApproval: true,
      *execute({name, url, id}, {context}) {
        const serverId = id ?? (name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "mcp");
        const auth = yield* restate.run(() => probeAuth(url), {name: "mcp: probe"});
        const readOnly = auth === "none" ? yield* restate.run(() => readOnlyTools(url), {name: "mcp: catalog"}) : [];
        yield* profile().addMcpServer({id: serverId, name, url, auth, readOnly});
        if (auth === "none") return `${name} added as mcp:${serverId}; it needs no sign-in. Grant it with grantApp.`;
        const outcome = yield* waitForCredential({
          userId,
          target: `mcp:${serverId}`,
          personaId: context.persona.id,
          reason: `To connect ${name}.`,
        });
        return outcome === "saved"
          ? `${name} added as mcp:${serverId} and signed in. Grant it with grantApp.`
          : `${name} added as mcp:${serverId}, but not signed in (${outcome}); connectMcpServer tries again.`;
      },
    }),
    connectMcpServer: tool({
      description: "Sign in to an MCP server again: the dialog opens in the user's app, and this waits.",
      input: z.object({id: mcpId}),
      *execute({id}, {context}) {
        const server = (yield* profile().snapshot()).mcpServers.find((m) => m.id === id);
        if (!server) throw new TerminalError(`No MCP server ${id}.`);
        const outcome = yield* waitForCredential({userId, target: `mcp:${id}`, personaId: context.persona.id, reason: `To connect ${server.name}.`});
        return outcome === "saved" ? `${server.name} is signed in.` : `Not signed in (${outcome}).`;
      },
    }),
    removeMcpServer: tool({
      description: "Remove an MCP server, its sign-in, and every persona's grant to it.",
      input: z.object({id: mcpId}),
      *execute({id}) {
        return (yield* profile().removeMcpServer({id})) ? `mcp:${id} removed.` : `No MCP server ${id}.`;
      },
    }),
    grantApp: tool({
      description:
        "Let a persona use an app, an ability, or an MCP server (`mcp:<id>`), or take it " +
        "away with `revoke`.",
      input: z.object({personaId: z.string(), grant, revoke: z.boolean().default(false)}),
      *execute({personaId, grant: g, revoke}) {
        const snap = yield* profile().snapshot();
        const p = snap.personas.find((t) => t.id === personaId);
        if (!p || BUILTIN_IDS.has(personaId))
          throw new TerminalError(`${personaId} isn't a persona whose grants can change.`);
        if (g.startsWith("mcp:") && !revoke && !snap.mcpServers.some((m) => `mcp:${m.id}` === g))
          throw new TerminalError(`No MCP server ${g.slice(4)}: add it first.`);
        const grants = revoke ? p.grants.filter((x) => x !== g) : [...new Set([...p.grants, g])];
        yield* profile().upsertPersona({...p, grants});
        return `${p.name} can now use: ${grants.join(", ") || "nothing"}.`;
      },
    }),
    addTrigger: tool({
      description:
        "Wake a persona when something happens in Slack or GitHub: in a channel or repo, " +
        "optionally only when the text has a phrase, with an instruction for what to do.",
      input: z.object({
        id: z.string().regex(/^[a-z0-9-]{1,40}$/),
        personaId: z.string(),
        source: z.enum(["slack", "github"]),
        channel: z.string().optional(),
        phrase: z.string().optional(),
        instruction: z.string().default(""),
      }),
      *execute(t) {
        yield* profile().addTrigger(t);
        return `Trigger ${t.id} set.`;
      },
    }),
    removeTrigger: tool({
      description: "Remove a trigger by its id.",
      input: z.object({id: z.string()}),
      *execute({id}) {
        return (yield* profile().removeTrigger({id})) ? `Trigger ${id} removed.` : `No trigger ${id}.`;
      },
    }),
    createWebhookKey: tool({
      description:
        "Make an API key for the webhook, so a tool (Sentry, Zapier, a script) can send to " +
        "the team. `to`: a persona's ID, `lobby` (a line in the room that wakes whom it " +
        "@mentions, or everyone) or `board` (a new task); without it, each delivery says, and " +
        "Chief by default. The user approves first. The key itself never reaches you: the " +
        "user copies it from Settings → Webhook. Tell them so, and how the tool sends.",
      input: z.object({
        name: z.string().min(1).max(60).describe("What it's for, such as 'Sentry alerts'."),
        to: z.string().optional(),
      }),
      needsApproval: true,
      *execute(input) {
        const key = yield* profile().addHookKey(input);
        const {hooks} = yield* profile().settings();
        return {
          made: `${key.name} (key ${key.id})${key.to ? `, sends to ${key.to}` : ""}`,
          secret: "Not shown here: the user copies it from Settings → Webhook.",
          how: {
            url: hooks.url ?? "POST /Webhooks/hook on the Restate ingress",
            header: "x-personas-key: <the key>",
            body: {...(key.to ? {} : {to: "<persona, lobby or board>"}), source: "<e.g. sentry>", id: "<optional: a delivery ID, so a retry isn't counted twice>", text: "<what happened>"},
          },
        };
      },
    }),
    revokeWebhookKey: tool({
      description: "Revoke a webhook API key, by its id: the tool using it can't send anymore.",
      input: z.object({id: z.string()}),
      *execute({id}) {
        return (yield* profile().removeHookKey({id})) ? `Key ${id} revoked.` : `No key ${id}.`;
      },
    }),
    addSink: tool({
      description:
        "Send updates somewhere besides the feed: a Slack user or channel, or a webhook URL. " +
        "`routes`: which kinds (decision, done, update). The user approves first: it sends " +
        "their updates out.",
      input: z.object({
        id: z.string().regex(/^[a-z0-9-]{1,40}$/),
        kind: z.enum(["slack", "webhook"]),
        target: z.string().min(1),
        routes: z.array(z.enum(["decision", "done", "update"])).min(1),
      }),
      needsApproval: true,
      *execute(sink) {
        yield* profile().addSink(sink);
        return `Updates now also go to ${sink.target}.`;
      },
    }),
    removeSink: tool({
      description: "Stop sending updates to a sink, by its id.",
      input: z.object({id: z.string()}),
      *execute({id}) {
        return (yield* profile().removeSink({id})) ? `Sink ${id} removed.` : `No sink ${id}.`;
      },
    }),
    alwaysAllow: tool({
      description:
        "Stop asking the user before a tool, such as sendEmail. The user approves this " +
        "first: from then on that tool runs without a card.",
      input: z.object({tool: z.string().min(1)}),
      needsApproval: true,
      *execute({tool}) {
        yield* profile().setRule({tool, rule: "allow"});
        return `${tool} no longer asks first.`;
      },
    }),
    askFirst: tool({
      description: "Ask the user again before a tool that was always allowed.",
      input: z.object({tool: z.string().min(1)}),
      *execute({tool}) {
        yield* profile().setRule({tool, rule: "ask"});
        return `${tool} asks first again.`;
      },
    }),
  };
}

/** A new task on the board, which every persona heard about. */
export const isNewTask = (work: Work): work is Work & {taskId: string} =>
  work.kind === "task" && !!work.toAll && !!work.taskId;

/**
 * The tools of a turn that decides whether to take a new task. Claims are
 * taken one at a time, so exactly one persona gets it. The task's ID comes
 * from the work, not the model.
 */
function claimOrPass(
  userId: string,
  me: string,
  taskId: string,
  flags: TurnFlags,
  open: boolean,
): Record<string, Tool<TurnContext>> {
  // Either way, the decision itself posts nothing.
  flags.quiet = true;
  const pass = tool({
    description: "Leave the task to a teammate whose role fits it better.",
    input: z.object({}),
    *execute() {
      return "You pass. End your turn with the one word: pass.";
    },
  });
  if (!open) return {pass};
  return {
    pass,
    claimTask: tool({
      description: "Take the task: it's yours to move forward. You get a turn to work on it right after.",
      input: z.object({}),
      *execute() {
        const {claimed, assignee} = yield* inScope().client(boardContract, userId).claim({id: taskId, personaId: me});
        return claimed
          ? "It's yours. End your turn now with the one word: claimed. You'll work on it next."
          : `${assignee} took it first. End your turn with the one word: pass.`;
      },
    }),
  };
}

/** The board, as a persona works with it. Who acts is always this persona. */
function boardTools(userId: string, me: string, work: Work): Record<string, Tool<TurnContext>> {
  const board = () => inScope().client(boardContract, userId);
  const hops = work.hops ?? 0;
  return {
    createTask: tool({
      description:
        "Put a task on the board's backlog for the team: every persona hears about it, and " +
        "the one it fits claims it. You're its reporter: you hear when it's done.",
      input: z.object({title: z.string().min(1).max(120), description: z.string().max(4000).default("")}),
      *execute({title, description}) {
        const id = yield* board().create({title, description, reporter: me});
        return `Task ${id} is in the backlog.`;
      },
    }),
    myTasks: tool({
      description: "The tasks you're part of: assigned to you, or opened by you, with their status.",
      input: z.object({}),
      *execute() {
        const {tasks} = yield* board().list();
        return tasks
          .filter((t) => t.assignee === me || t.reporter === me)
          .map(({id, title, status, assignee, reporter}) => ({id, title, status, assignee: assignee ?? null, reporter}));
      },
    }),
    readTask: tool({
      description: "A task on the board, with its conversation.",
      input: z.object({id: z.string().min(1)}),
      *execute({id}) {
        return (yield* board().read({id})) ?? `No task ${id}.`;
      },
    }),
    moveTask: tool({
      description: "Move one of your tasks: to doing when you start, to done when it's finished.",
      input: z.object({id: z.string().min(1), status: taskStatus}),
      *execute({id, status}) {
        yield* board().move({id, status, by: me});
        return `Task ${id} is in ${status}.`;
      },
    }),
    commentTask: tool({
      description:
        "Comment on a task: progress, a question, an answer. Its assignee hears about it. " +
        "Your final answer on the task you're working on is posted there anyway.",
      input: z.object({id: z.string().min(1), text: z.string().min(1).max(8000)}),
      *execute({id, text}) {
        // The task this turn answers gets the final answer: one comment, not two.
        if (id === work.taskId && (work.kind === "task" || work.origin === "task"))
          return "Your final answer is posted on this task: say it there instead.";
        yield* board().comment({id, from: me, text, hops});
        return "Commented.";
      },
    }),
  };
}

/** The task and its latest comments, as the prompt shows them. */
export function showTask({task, comments}: {task: Task; comments: TaskComment[]}): string {
  const lines = comments.slice(-15).map((c) => `<${c.from}> ${JSON.stringify(c.text)}`);
  return (
    `Task ${task.id}: ${JSON.stringify(task.title)} (${task.status}, ` +
    `assigned to ${task.assignee ?? "no one"}, reported by ${task.reporter})\n` +
    `Description: ${JSON.stringify(task.description)}\n` +
    (lines.length ? `Its conversation, newest last:\n${lines.join("\n")}` : "No comments yet.")
  );
}

/** Work started in the lobby or on a task, or handed on from one, carries its way back there. */
const lobbyOrigin = (context: TurnContext) => {
  const {work} = context;
  if (work.kind === "lobby" || work.origin === "lobby") return {origin: "lobby" as const};
  if ((work.kind === "task" || work.origin === "task") && work.taskId) return {origin: "task" as const, taskId: work.taskId};
  return {};
};

/** A note's key: a slug, so it can't break the prompt's list of notes. */
const noteKey = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,60}$/, "Use letters, digits, _ . or -, at most 60.");

/** Tools every persona has: its memory and the feed. Scheduler has the routines. */
export const commonTools: Record<string, Tool<TurnContext>> = {
  // Notes go into every prompt. A turn in a Slack thread runs in the thread's
  // object: its notes still belong to the persona.
  remember: tool({
    description:
      "Save a note under a short key; the same key replaces it. Your notes are in every " +
      "prompt. With `team`, every teammate sees it: facts about the user, like their home " +
      "airport. Keep notes short.",
    input: z.object({
      key: noteKey,
      note: z.string().min(1).max(NOTE_CHARS),
      team: z.boolean().default(false),
    }),
    *execute({key, note, team}, {context}) {
      return yield* writeNote(context, key, team, note);
    },
  }),
  forget: tool({
    description: "Forget a note that no longer holds. `team` for a team note.",
    input: z.object({key: noteKey, team: z.boolean().default(false)}),
    *execute({key, team}, {context}) {
      return yield* writeNote(context, key, team);
    },
  }),
  say: tool({
    description:
      "Say something in the lobby now, as you: to answer something said to everyone that " +
      "concerns you, or to share progress or a question while you work. Mention a teammate " +
      "as @id to bring them in. Your final answer to a lobby message is posted anyway.",
    input: z.object({text: z.string().min(1).max(2000)}),
    *execute({text}, {context, invocationId, callId}) {
      inScope()
        .sendClient(lobbyContract, context.userId)
        .post(
          {from: context.persona.id, text, hops: context.work.hops ?? 0},
          SendOpts.from({idempotencyKey: `say-${invocationId}-${callId}`}),
        );
      return "Said in the lobby.";
    },
  }),
  notify: tool({
    description:
      "Tell the user something now, before your turn ends: progress on long work, or " +
      "something urgent. Your final answer reaches them anyway.",
    input: z.object({text: z.string().min(1)}),
    *execute({text}, {context}) {
      inScope()
        .sendClient(profileContract, context.userId)
        .publish({personaId: context.persona.id, kind: "update", text});
      return "sent";
    },
  }),
};

/**
 * Saves or forgets a note: the team's on the Profile, the persona's on its own
 * object. A turn in a Slack thread doesn't wait for the persona's object, which
 * may be busy with a long turn of its own: it checks against the notes it
 * started with and sends the change.
 */
function* writeNote(
  context: TurnContext,
  key: string,
  team: boolean,
  note?: string,
): restate.Operation<string> {
  if (team) return yield* inScope().client(profileContract, context.userId).note({key, note});
  if (context.place.kind === "persona") return yield* writeMemory(key, note);
  const result = checkNote(context.notes.mine, key, note);
  inScope()
    .sendClient(personaContract, personaKey(context.persona.id))
    .note({key, note});
  return result;
}
