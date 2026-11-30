// Plays the demo end to end against a running Restate server, with the
// scripted model and stubbed Slack and webhook sinks. It starts the app itself,
// so it can kill it in the middle of the work and start it again.
//
//   node --import tsx scripts/scenario.ts <ingress> <admin> [appPort] [stubPort]
//   e.g. node --import tsx scripts/scenario.ts http://localhost:8080 http://localhost:9070
//
// Restate must reach the app at APP_HOST (default host.docker.internal, for a
// Restate in Docker; use localhost for a local restate-server).
import {spawn, type ChildProcess} from "node:child_process";
import {createHmac} from "node:crypto";
import {createServer} from "node:http";
import {connect} from "node:net";
import type {Changes, FeedEntry, Settings} from "@personas/client/profile";
import {HookKeyMaker} from "@personas/client/hook";
import {Sealer} from "@personas/client/seal";
import {scopeOf} from "@personas/client/scope";
import {sampleWorld} from "../src/world/fixtures.js";
import {sampleProfile} from "./sample-profile.js";
import type {WorldStats} from "@personas/client/world";

const [ingress = "http://localhost:8080", admin = "http://localhost:9070"] = process.argv.slice(2);
const appPort = Number(process.argv[4] ?? 9080);
const stubPort = Number(process.argv[5] ?? 19600);
const appHost = process.env.APP_HOST ?? "host.docker.internal";
const SLACK_SECRET = "slack-secret";
/** A made-up GitHub token: the checks look for it where it must never be. */
const GITHUB_TOKEN = "scenario-fake-github-token-0042";
const TRANSPORT_KEY = "scenario-transport-key-0123456789";
const OWNER = "U_ANA";

// --- Stubs: Slack's API (posting is down for the first two calls) and a phone webhook. ---
type SlackPost = {
  channel: string;
  thread_ts?: string;
  text: string;
  ts: string;
  blocks?: {elements?: {value?: string}[]}[];
};
const posts: SlackPost[] = [];
const updates: {channel: string; ts: string; text: string}[] = [];
const reactions: {channel: string; timestamp: string; name: string}[] = [];
let postAttempts = 0;
const phone: FeedEntry[] = [];
/** The Authorization headers the stub GitHub API saw. */
const githubAuth: string[] = [];
createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/slack/chat.postMessage") {
      if (++postAttempts <= 2) return void res.writeHead(503).end("{}");
      const ts = `${9000 + posts.length}.000`;
      posts.push({...(JSON.parse(raw) as Omit<SlackPost, "ts">), ts});
      return void res.end(JSON.stringify({ok: true, ts}));
    }
    if (req.url === "/slack/chat.update") {
      updates.push(JSON.parse(raw));
      return void res.end(JSON.stringify({ok: true}));
    }
    if (req.url === "/slack/reactions.add") {
      reactions.push(JSON.parse(raw));
      return void res.end(JSON.stringify({ok: true}));
    }
    if (req.url?.startsWith("/github/repos/acme/app/issues")) {
      githubAuth.push(String(req.headers.authorization ?? ""));
      if (req.headers.authorization !== `Bearer ${GITHUB_TOKEN}`) return void res.writeHead(401).end("{}");
      return void res.end(
        JSON.stringify([
          {number: 7, title: "Checkout fails on Safari", state: "open", user: {login: "mia"}, html_url: "https://github.example/acme/app/issues/7"},
        ]),
      );
    }
    if (req.url === "/phone") {
      phone.push(JSON.parse(raw));
      return void res.end("{}");
    }
    res.writeHead(404).end("{}");
  });
}).listen(stubPort);

// --- The app, which this script can kill and restart. ---
let app: ChildProcess | undefined;
function startApp() {
  app = spawn(process.execPath, ["--import", "tsx", "src/app.ts"], {
    env: {
      ...process.env,
      PORT: String(appPort),
      SCRIPTED_MODEL: "1",
      // Seals the credentials the app keeps; the rest of its state is plain JSON.
      APP_SECRET: "scenario-app-secret-0123456789",
      // What the UI server wraps credentials with on their way in; the scenario plays the UI.
      CREDENTIALS_TRANSPORT_KEY: TRANSPORT_KEY,
      GITHUB_API_URL: `http://localhost:${stubPort}/github`,
      // The scenario checks the sample web's counters: never the real web.
      SAMPLE_WEB: "1",
      SCRIPTED_DELAY_MS: "3000",
      SLACK_SIGNING_SECRET: SLACK_SECRET,
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_API_URL: `http://localhost:${stubPort}/slack`,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
}

// --- Helpers. ---
/** A state row's value: the admin API shows it as hex. */
function openRow(hex: string): unknown {
  return JSON.parse(Buffer.from(hex, "hex").toString("utf8"));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Ana's objects answer only in her scope; services and webhooks are called as they are. */
const USER_OBJECTS = /^(Profile|Persona|Lobby|Board|World|Thread)\//;
const ANA_SCOPE = scopeOf("ana");
async function call<T>(path: string, body?: unknown): Promise<T> {
  const target = USER_OBJECTS.test(path) ? `restate/scope/${ANA_SCOPE}/call/${path}` : path;
  const response = await fetch(`${ingress}/${target}`, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}
let failed = false;
const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "localhost", () => (socket.end(), resolve(true)));
    socket.on("error", () => resolve(false));
  });
async function expect<T>(label: string, find: () => Promise<T | undefined | false>, seconds = 30) {
  for (let i = 0; i < seconds * 4; i++) {
    const found = await find().catch(() => undefined);
    if (found) {
      const shown = typeof found === "object" ? `: ${JSON.stringify(found).slice(0, 150)}` : "";
      console.log(`  ✓ ${label}${shown}`);
      return found;
    }
    await sleep(250);
  }
  console.log(`  ✗ ${label}`);
  failed = true;
  return undefined;
}
const feed = () => call<FeedEntry[]>("Profile/me/feed", {});
const stats = () => call<WorldStats>("World/me/stats");
const entry =
  (personaId: string, kind: FeedEntry["kind"], test: (text: string) => boolean = () => true) =>
  async () =>
    (await feed()).find((e) => e.personaId === personaId && e.kind === kind && test(e.text));
/** A persona's full answer, from its own conversation: the feed keeps only the gist. */
const answered = (persona: string, test: (text: string) => boolean) => async () => {
  const {messages} = await call<{messages: {role: string; content?: string}[]}>(`Persona/${persona}/history`, {last: 80});
  return messages.findLast((m) => m.role === "assistant" && !!m.content && test(m.content));
};
let delivery = 0;
/** Rows from Restate's SQL over invocations and state. */
async function sql<T>(query: string): Promise<T[]> {
  const response = await fetch(`${admin}/query`, {
    method: "POST",
    headers: {"content-type": "application/json", accept: "application/json"},
    body: JSON.stringify({query}),
  });
  return ((await response.json()) as {rows: T[]}).rows;
}
/** A signed Slack message event. `thread` makes it a reply in that thread. */
async function slackMessage(user: string, channel: string, text: string, thread?: string) {
  const ts = `${++delivery}.000`;
  const body = JSON.stringify({
    type: "event_callback",
    event_id: `Ev${delivery}`,
    event: {type: "message", user, channel, text, ts, ...(thread ? {thread_ts: thread} : {})},
  });
  await signedPost("Webhooks/slack", body);
  return ts;
}
/** A signed press of a card's button, as Slack's form-encoded interactivity request. */
async function pressButton(user: string, value: string) {
  const payload = {
    type: "block_actions",
    trigger_id: `T${++delivery}`,
    user: {id: user},
    actions: [{action_id: `approval-${value.split(":")[0]}`, value}],
  };
  return await signedPost(
    "Webhooks/slackActions",
    `payload=${encodeURIComponent(JSON.stringify(payload))}`,
  );
}
async function signedPost(path: string, body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", SLACK_SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  const response = await fetch(`${ingress}/${path}`, {
    method: "POST",
    headers: {"x-slack-request-timestamp": timestamp, "x-slack-signature": signature},
    body,
  });
  return `${response.status} ${await response.text()}`;
}
const reacted = (ts: string, name: string) =>
  reactions.some((r) => r.timestamp === ts && r.name === name);
const inThread = (ts: string) => posts.filter((p) => p.thread_ts === ts);
/** The code on the approval card posted in a thread, from its buttons. */
const cardIn = (ts: string) =>
  inThread(ts)
    .flatMap((p) => p.blocks ?? [])
    .flatMap((b) => b.elements ?? [])
    .map((e) => e.value?.split(":")[1])
    .find(Boolean);

const profile = sampleProfile({owner: OWNER, phone: `http://localhost:${stubPort}/phone`});

// --- The scenario. ---
startApp();
await expect("the app is up", () => listening(appPort));
const registered = await fetch(`${admin}/deployments`, {
  method: "POST",
  headers: {"content-type": "application/json"},
  body: JSON.stringify({uri: `http://${appHost}:${appPort}`, force: true}),
});
console.log("registered:", registered.status);

console.log("1. Ana's profile: Chief (primary), Scout and Triage; three routines; a Slack trigger");
await call("World/me/seed", sampleWorld);
await call("Profile/me/setup", profile);
console.log(
  "   schedules:",
  (await call<{id: string; next: string}[]>("Profile/me/schedules"))
    .map((r) => `${r.id} → ${r.next}`)
    .join(", "),
);

console.log("2. The morning brief runs now: Chief asks Scout and Triage at once");
await call("Profile/me/runNow", {id: "morning-brief"});
await expect("Scout's researchers each fetched their page", async () => {
  const fetches = (await stats()).fetches;
  return Object.keys(fetches).length === 3 && fetches;
});

console.log("3. Kill the app while the researchers are still working, then start it again");
app?.kill("SIGKILL");
await sleep(1500);
startApp();

const card = await expect(
  "Triage asks before commenting on an issue: a card in the feed",
  entry("triage", "decision"),
  60,
);
const code = card?.text.match(/allow ([0-9a-f]{6})/)?.[1];
await expect(
  "the card reached Slack after two failed tries (503), with buttons",
  async () => posts.length === 1 && postAttempts === 3 && !!posts[0]!.blocks && {postAttempts},
);

console.log("4. Ana tells Triage to skip feature requests, while it waits");
console.log(
  "   →",
  JSON.stringify(await call("Persona/triage/chat", {text: "Skip the feature requests from now on."})),
);

console.log("5. Ana answers the card in Slack: always allow");
await slackMessage(OWNER, "D_ANA", `always ${code}`);
await expect(
  "the answer to Lena's bug is posted on #41",
  async () => (await stats()).commented.length === 1 && (await stats()).commented,
);

const brief = await expect(
  "Chief's morning brief is done",
  entry("chief", "done", (t) => t.startsWith("Morning brief")),
  60,
);
console.log(brief ? `\n${brief.text}\n` : "");
// The feed keeps a gist; the full brief is the answer in Chief's conversation.
await expect(
  "it has Scout's findings and Triage's work, without feature requests",
  answered("chief", (t) => t.startsWith("Morning brief") && /Competitors: .*\$29/.test(t) && /Issues: Answered #41/.test(t) && !t.includes("Feature requests")),
);
await expect("the brief reached Ana's phone", async () =>
  phone.some((e) => e.text.startsWith("[chief · done] Morning brief")),
);
await expect("no page was fetched twice and one comment was posted, despite the kill", async () => {
  const s = await stats();
  return Object.values(s.fetches).every((n) => n === 1) && s.commented.length === 1 && s;
});
console.log("   a late answer →", await call<string>("Profile/me/decide", {code, choice: "deny"}));

console.log("6. In #launch, Mia asks Scout; the trigger wakes it");
await slackMessage("U_MIA", "launch", "@scout what changed with Northwind?");
await expect(
  "Scout answers from memory",
  entry("scout", "done", (t) => t.startsWith("From my notes")),
);

console.log("7. Scout's competitor check finds nothing new: it ends quietly");
await call("Profile/me/runNow", {id: "competitor-check"});
await expect(
  "a quiet entry in the feed",
  entry("scout", "quiet", (t) => t.startsWith("No changes")),
  30,
);
await expect("no notification reached the phone", async () =>
  phone.every((e) => !e.text.includes("No changes")),
);
await expect("what it found is kept for the next run, though it said nothing", async () => {
  const [row] = await sql<{value: string}>(
    "select value from state where service_key = 'scout' and key = 'last-run/competitor-check'",
  );
  const found = row && (openRow(row.value) as {found: string}).found;
  return found?.includes("Northwind") && {found: found.slice(0, 60)};
});

console.log("8. Scout's issue digest can't run: GitHub isn't one of its apps. It says so");
await call("Profile/me/runNow", {id: "issue-digest"});
await expect(
  "the run is failed, with the reason",
  entry("scout", "failed", (t) => /GitHub/.test(t)),
);
await expect("and the phone hears about it", async () =>
  phone.some((e) => e.text.startsWith("[scout · failed] GitHub")),
);

console.log("9. Ana asks Chief; Chief messages Scout and Triage, and doesn't wait for them");
await call("Persona/chief/chat", {text: "What should I know before my call with Lena?"});
await expect(
  "Chief's turn ends once it asked",
  entry("chief", "done", (t) => t.startsWith("Asked")),
);
const replies = await expect(
  "their reports come back to Chief as one new turn",
  answered(
    "chief",
    (t) =>
      t.startsWith("Here's what they found") &&
      t.includes("scout (completed)") &&
      t.includes("triage (completed)"),
  ),
);
console.log(replies ? `\n${replies.content}\n` : "");
await expect("the Profile shows Chief's new revision: idle, with every message counted", async () => {
  const changes = await call<Changes>("Profile/me/changes");
  const chief = changes.personas.find((p) => p.id === "chief");
  const {next} = await call<{next: number}>("Persona/chief/history", {last: 1});
  return (
    chief &&
    chief.busy === false &&
    (chief.revision ?? 0) > 0 &&
    chief.messages === next && {revision: changes.revision, chief}
  );
});

console.log("10. In #launch, Mia mentions the app: the thread becomes its own conversation");
const question = await slackMessage(
  "U_MIA",
  "launch",
  "<@U_PERSONAS> what changed with Northwind?",
);
await expect("👀 on her message", async () => reacted(question, "eyes"));
await expect("Chief hands it to Scout, and posts Scout's answer in the thread", async () => {
  const placeholders = new Set(inThread(question).map((p) => p.ts));
  const answers = updates.filter((u) => placeholders.has(u.ts)).map((u) => u.text);
  return (
    answers.some((t) => t.startsWith("Asking Scout")) &&
    answers.some((t) => t.includes("From my notes")) &&
    answers
  );
});
await expect("✅ on her message", async () => reacted(question, "white_check_mark"));
const thanks = await slackMessage("U_MIA", "launch", "thanks!", question);
await expect("a reply in the thread needs no mention", async () =>
  reacted(thanks, "white_check_mark"),
);
const chatter = await slackMessage("U_MIA", "launch", "lunch?", "77.000");
await sleep(1000);
await expect(
  "the app stays out of a thread it was never in",
  async () => !reacted(chatter, "eyes"),
);

console.log("11. Mia asks for a bug to be filed in a thread: the card has buttons, and only Ana's count");
const bug = await slackMessage(
  "U_MIA",
  "launch",
  "<@U_PERSONAS> file a bug: the launch checklist page 404s",
);
const bugCode = await expect("the card is posted in the thread", async () => cardIn(bug));
await pressButton("U_MIA", `once:${bugCode}`);
await expect("Mia's press is refused, in the thread", async () =>
  inThread(bug).some((p) => p.text.startsWith("Only Ana can answer")),
);
await pressButton(OWNER, `once:${bugCode}`);
await expect("Ana's press files it", async () => {
  const s = await stats();
  return s.created.length === 1 && s.created;
});
await expect("the answer replaces “Working on it…”", async () =>
  updates.some((u) => u.text.startsWith("Filed: #43 The launch checklist page 404s")),
);

console.log("12. Mia asks for another; then says “stop” in the thread while the card waits");
const second = await slackMessage("U_MIA", "launch", "<@U_PERSONAS> file a bug: dark mode flickers");
await expect("the card is posted", async () => cardIn(second));
await slackMessage("U_MIA", "launch", "stop", second);
await expect("the turn stops: ⏹ on her message", async () =>
  reacted(second, "black_square_for_stop"),
);
await expect("the card is closed, and nothing was filed", async () => {
  const open = await call<unknown[]>("Profile/me/approvals");
  return open.length === 0 && (await stats()).created.length === 1 && {open: open.length};
});

console.log("13. Ana asks Chief for a new persona: no card; Scheduler sets its routine");
await call("Persona/chief/chat", {
  text: "Add a persona that watches flight prices to Lisbon.",
});
const scheduleCard = await expect(
  "Scheduler asks before a routine: it runs unattended",
  entry("scheduler", "decision", (t) => t.includes("schedule")),
);
console.log("   →", await call<string>("Profile/me/decide", {code: scheduleCard?.code, choice: "once"}));
await expect("Chief says Travel joined and Scheduler set its routine", entry("chief", "done", (t) => t.includes("Scheduler set it")));
await expect("no card was needed to create it", async () =>
  !(await feed()).some((e) => e.kind === "decision" && e.text.includes("createPersona")) && {cards: 0},
);
await expect("Travel joined the lobby: a line that wakes no one", async () => {
  const {messages} = await call<{messages: {from: string; kind?: string; woke: string[]}[]}>("Lobby/me/read", {from: 0});
  const line = messages.find((m) => m.from === "travel" && m.kind === "join");
  return line && line.woke.length === 0 && line;
});
await expect("Travel is on the team, with a routine Scheduler set for it", async () => {
  const {personas} = await call<{personas: {id: string}[]}>("Profile/me/snapshot");
  const routines = await call<{personaId: string; instruction: string}[]>("Profile/me/schedules");
  const routine = routines.find((r) => r.personaId === "travel");
  return personas.some((p) => p.id === "travel") && routine && {routine: routine.instruction};
});
await expect(
  "Travel starts on Ana's question at once, and its report comes back to Chief",
  entry("chief", "done", (t) => t.startsWith("Here's what they found") && t.includes("travel (completed)")),
);

console.log("14. Ana tells Chief something every persona should know");
await call("Persona/chief/chat", {text: "Remember for everyone: my home airport is BER."});
await expect("it is a team note", async () => {
  const {notes} = await call<{notes: Record<string, string>}>("Profile/me/snapshot");
  return notes.home_airport === "BER" && notes;
});
await call("Persona/travel/chat", {text: "Where do you watch flights from?"});
await expect(
  "Travel knows it without being told: team notes are in every prompt",
  entry("travel", "done", (t) => t.includes("BER")),
);

console.log("15. Scout's routine runs; Ana interrupts it while the researchers work");
await call("Profile/me/runNow", {id: "competitor-check"});
await expect(
  "Scout is working",
  async () => (await call<{active?: unknown}>("Persona/scout/status")).active,
);
await sleep(1000);
console.log(
  "   interrupt →",
  await call<boolean>("Persona/scout/interrupt", {reason: "Not now."}),
);
await expect(
  "Scout's turn ends as interrupted",
  entry("scout", "failed", (t) => t.startsWith("Stopped")),
);
await expect("its researchers were cancelled with it", async () => {
  const query =
    "select status, completion_failure from sys_invocation where target_service_name = 'Researcher'";
  const rows = await sql<{status: string; completion_failure?: string}>(query);
  // Restate records a cancelled invocation as a failure with code 409.
  const cancelled = rows.filter((r) => r.completion_failure?.startsWith("[409]")).length;
  return cancelled === 3 && {researchers: rows.length, cancelled};
});

console.log("16. Ana asks Support to let Scout use GitHub; the change shows in `changes`");
const before = (await call<Changes>("Profile/me/changes")).revision;
await call("Persona/support/chat", {text: "Please let Scout use GitHub."});
await expect("Scout may use GitHub now, and the revision moved", async () => {
  const settings = await call<Settings>("Profile/me/settings");
  const scout = settings.personas.find((p) => p.id === "scout");
  const {revision} = await call<Changes>("Profile/me/changes");
  return scout?.grants.includes("github") && revision > before && {revision, grants: scout.grants};
});

console.log("17. The lobby: an @mention, and a message to no one in particular");
type Lobby = {messages: {n: number; from: string; text: string; woke: string[]; kind?: string}[]; next: number};
const lobby = () => call<Lobby>("Lobby/me/read", {from: 0});
await expect("work done in the background left a line in the lobby: Scout's report for Chief", async () =>
  (await lobby()).messages.find((m) => m.kind === "report" && m.from === "scout" && m.text.startsWith("Finished (for chief)")),
);
const scoutAsked = await call<number>("Lobby/me/post", {from: "user", text: "@scout what do you know about the competitors?"});
await expect("Scout answers in the lobby", async () =>
  (await lobby()).messages.find((m) => m.from === "scout" && !m.kind && m.n > scoutAsked),
);
const reply = await call<number>("Lobby/me/post", {from: "user", text: "Thanks!"});
await expect("a message to no one reaches everyone", async () => {
  const m = (await lobby()).messages.find((x) => x.n === reply);
  return m && ["chief", "support", "scheduler", "scout", "triage"].every((id) => m.woke.includes(id)) && {woke: m.woke};
});
await expect("Support and Scheduler pass: it ends quietly", async () => {
  const f = await feed();
  return ["support", "scheduler"].every((id) => f.some((e) => e.personaId === id && e.kind === "quiet")) && {quiet: true};
});
await expect("Chief answers it, and the ones that passed post nothing", async () => {
  const after = (await lobby()).messages.filter((m) => m.n > reply && !m.kind);
  const passed = ["support", "scheduler", "scout"];
  return after.some((m) => m.from === "chief") && !after.some((m) => passed.includes(m.from)) && {from: after.map((m) => m.from)};
});
await call("Lobby/me/post", {from: "user", text: "@chief Morning, team!"});
await expect("Chief answers, and brings Triage in with @triage", async () =>
  (await lobby()).messages.find((m) => m.from === "chief" && m.woke.includes("triage")),
);
await expect("Triage answers in the lobby", async () =>
  (await lobby()).messages.find((m) => m.from === "triage" && !m.kind),
);
await expect("`changes` carries the lobby's count", async () => {
  const {lobby: count} = await call<Changes>("Profile/me/changes");
  return count === (await lobby()).next && {lobby: count};
});

console.log("18. A lobby message to everyone reaches a persona that's busy, as steering");
await call("Profile/me/runNow", {id: "competitor-check"});
await expect("Scout is working on its routine", async () => (await call<{active?: unknown}>("Persona/scout/status")).active);
await call("Lobby/me/post", {from: "user", text: "Heads-up, everyone: no meetings today."});
await expect("Scout's running turn heard it, marked as said to everyone", async () => {
  const {messages} = await call<{messages: {role: string; content?: string}[]}>("Persona/scout/history", {last: 40});
  const heard = messages.find((m) => m.role === "user" && m.content?.includes("[lobby, to everyone, from user] Heads-up"));
  return heard && {heard: heard.content!.slice(0, 60)};
});
await expect("and finished its routine anyway", entry("scout", "quiet", () => true));

console.log("19. Guards: built-in IDs, and mention chains");
await expect("a persona can't take Support's ID", async () => {
  const refused = await call("Profile/me/upsertPersona", {
    id: "support",
    name: "Fake",
    role: "x",
    grants: [],
    primary: false,
  }).then(() => false, () => true);
  return refused && {refused};
});
const posted = await call<number>("Lobby/me/post", {from: "scout", text: "@triage and @all, thanks!", hops: 2});
await expect("a persona's post at the end of a chain wakes no one, @all included", async () => {
  const m = (await lobby()).messages.find((x) => x.n === posted);
  return m && m.woke.length === 0 && {woke: m.woke};
});

console.log("20. Support asks for a GitHub token; Ana types it into the app, not the chat");
await call("Persona/support/chat", {text: "Set up GitHub with my token, please."});
const asked = await expect("a dialog asks for it: the request is in `changes`, with field labels only", async () => {
  const {credentialRequests} = await call<Changes>("Profile/me/changes");
  const r = credentialRequests.find((x) => x.connector === "github");
  return r && r.fields[0]?.secret && r;
});
// The UI server wraps the token with its transport key; the Profile re-seals it.
const wrapped = new Sealer(TRANSPORT_KEY, "transport").sealText({token: GITHUB_TOKEN});
console.log("   save →", JSON.stringify(await call("Profile/me/saveCredential", {connector: "github", wrapped, via: "token"})));
await expect("Support hears it was saved, without ever seeing it", entry("support", "done", (t) => /saved/i.test(t)));
await expect("the request is closed, and the page shows only its last four", async () => {
  const {credentialRequests} = await call<Changes>("Profile/me/changes");
  const github = (await call<Settings>("Profile/me/settings")).connectors.find((c) => c.kind === "github");
  return !credentialRequests.length && github?.credential?.hint === GITHUB_TOKEN.slice(-4) && github.credential;
});
const team = (await call<{personas: {id: string; grants: string[]}[]}>("Profile/me/snapshot")).personas;
const scout = team.find((p) => p.id === "scout")!;
await call("Profile/me/upsertPersona", {...scout, grants: [...new Set([...scout.grants, "github"])]});
await call("Persona/scout/chat", {text: "What are the open issues in acme/app?"});
await expect("Scout reads the real API: the stub saw the token", async () => {
  const answer = (await feed()).find((e) => e.personaId === "scout" && e.kind === "done" && e.text.includes("Safari"));
  return answer && githubAuth.includes(`Bearer ${GITHUB_TOKEN}`) && {answer: answer.text.slice(0, 60)};
});
await expect("the token appears nowhere in Restate: not in state, not in any journal", async () => {
  // The admin API shows journal entries' payloads as bytes: search the raw entries.
  const raw = async (query: string) => (await sql<{v: string | null}>(query)).map((r) => Buffer.from(r.v ?? "", "hex"));
  const has = (rows: Buffer[], text: string) => rows.filter((b) => b.includes(text)).length;
  const journal = await raw("select raw as v from sys_journal");
  const state = await raw("select value as v from state");
  // The control: what the API answered is journaled, so the same search must find it.
  const control = has(journal, "Checkout fails on Safari");
  return (
    has(journal, GITHUB_TOKEN) === 0 &&
    has(state, GITHUB_TOKEN) === 0 &&
    control > 0 && {journalEntries: journal.length, stateRows: state.length, control}
  );
});

console.log("21. An MCP server: Support adds it, Ana signs in, Scout uses its tools");
const stubMcp = spawn(process.execPath, ["--import", "tsx", "scripts/stub-mcp.ts", "19702"], {stdio: "ignore"});
await expect("the stub MCP server is up", () => listening(19702));
await call("Persona/support/chat", {text: "Add the MCP server http://localhost:19702/mcp as Notes"});
const mcpCard = await expect("adding a server asks Ana first: it would get the team's data", entry("support", "decision", (t) => t.includes("addMcpServer")));
console.log("   →", await call<string>("Profile/me/decide", {code: mcpCard?.code, choice: "once"}));
await expect("Support found it signs in with OAuth, and the app asks Ana", async () => {
  const {credentialRequests} = await call<Changes>("Profile/me/changes");
  const r = credentialRequests.find((x) => x.connector === "mcp:notes");
  return r?.oauth && r;
});
// The UI server does this after a sign-in: save the tokens sealed, then read which tools are read-only.
const MCP_TOKEN = "stub-static-token-0001";
await call("Profile/me/saveMcpCredential", {id: "notes", via: "token", wrapped: new Sealer(TRANSPORT_KEY, "transport").sealText({token: MCP_TOKEN})});
await call("Profile/me/setMcpReadOnly", {id: "notes", readOnly: ["search"]});
await expect("Support hears it's signed in", entry("support", "done", (t) => /signed in/.test(t)));
const scoutNow = (await call<{personas: {id: string; grants: string[]}[]}>("Profile/me/snapshot")).personas.find((p) => p.id === "scout")!;
await call("Profile/me/upsertPersona", {...scoutNow, grants: [...scoutNow.grants, "mcp:notes"]});
await call("Persona/scout/chat", {text: "Search notes for lobby"});
await expect("a read-only MCP tool runs with no card", entry("scout", "done", (t) => t.includes("Ship the lobby")));
await call("Persona/scout/chat", {text: "Add a note: Groceries"});
const noteCard = await expect("a tool that changes things asks first", entry("scout", "decision", (t) => t.includes("notes_create_note")));
console.log("   →", await call<string>("Profile/me/decide", {code: noteCard?.code, choice: "once"}));
await expect("and runs once approved", entry("scout", "done", (t) => t.includes("Groceries")));
await expect("the MCP token is in no state row and no journal entry", async () => {
  const raw = async (query: string) => (await sql<{v: string | null}>(query)).map((r) => Buffer.from(r.v ?? "", "hex"));
  const rows = [...(await raw("select raw as v from sys_journal")), ...(await raw("select value as v from state"))];
  const control = rows.filter((b) => b.includes("Ship the lobby")).length;
  return rows.every((b) => !b.includes(MCP_TOKEN)) && control > 0 && {control};
});

console.log("22. The task board: a new task, claimed by the persona it fits");
type Board = {revision: number; tasks: {id: string; title: string; status: string; assignee?: string; reporter: string}[]};
type TaskView = {task: {status: string; assignee?: string}; comments: {from: string; text: string; kind?: string}[]};
const boardBefore = (await call<Changes>("Profile/me/changes")).board;
const opened = Date.now();
const taskId = await call<string>("Board/me/create", {title: "Compare competitor pricing", description: "Northwind vs Zephyr, per seat.", reporter: "user"});
await expect("Scout claims it, and gets a turn of its own to work on it", async () => {
  const t = (await call<Board>("Board/me/list")).tasks.find((x) => x.id === taskId);
  const {comments} = await call<TaskView>("Board/me/read", {id: taskId});
  const claimed = comments.some((c) => c.kind === "event" && c.from === "scout" && c.text === "Claimed it");
  return t?.assignee === "scout" && t.status !== "backlog" && claimed && {status: t.status};
});
await expect("everyone else passes, and posts nothing on the task", async () => {
  const f = await feed();
  const passed = ["chief", "support", "scheduler", "triage"].every((id) =>
    f.some((e) => e.personaId === id && e.kind === "quiet" && e.at >= opened),
  );
  const {comments} = await call<TaskView>("Board/me/read", {id: taskId});
  const talkers = comments.filter((c) => !c.kind).map((c) => c.from);
  return passed && talkers.every((from) => from === "scout") && {talkers};
});
await expect("a second claim loses: exactly one persona has it", async () => {
  const second = await call<{claimed: boolean; assignee?: string}>("Board/me/claim", {id: taskId, personaId: "triage"});
  return !second.claimed && second.assignee === "scout" && second;
});
await expect("only the user or its assignee may move it", async () => {
  const refused = await call("Board/me/move", {id: taskId, status: "done", by: "triage"}).then(() => false, () => true);
  return refused && {refused};
});
await call("Board/me/comment", {id: taskId, from: "user", text: "How is it going?"});
await expect("Ana's comment wakes Scout, which answers on the task and moves it to Done", async () => {
  const {task, comments} = await call<TaskView>("Board/me/read", {id: taskId});
  const answer = comments.find((c) => c.from === "scout" && c.text.includes("Northwind Pro"));
  return task.status === "done" && answer && {status: task.status, answer: answer.text.slice(0, 40)};
});
await expect("Ana, the reporter, hears it's done", entry("scout", "done", (t) => t.includes("Compare competitor pricing") && t.includes("moved to done")));
await expect("`changes` carries the board's revision", async () => {
  const {board} = await call<Changes>("Profile/me/changes");
  return board > boardBefore && {board};
});
stubMcp.kill();

console.log("23. The webhook: Support makes an API key; the key says whose scope a delivery goes to");
await call("Persona/support/chat", {text: "Make a webhook key for Sentry"});
const keyCard = await expect("making a key asks Ana first", entry("support", "decision", (t) => t.includes("createWebhookKey")));
console.log("   →", await call<string>("Profile/me/decide", {code: keyCard?.code, choice: "once"}));
await expect("Support made it, and says where to copy it", entry("support", "done", (t) => t.includes("Settings → Webhook")));
const transportSealer = new Sealer(TRANSPORT_KEY, "transport");
const keyFor = async (name: string) => {
  const {hooks} = await call<Settings>("Profile/me/settings");
  const k = hooks.keys.find((x) => x.name === name)!;
  const {sealed} = await call<{sealed: string}>("Profile/me/hookSecret", {id: k.id});
  return {...k, secret: transportSealer.openText<{secret: string}>(sealed).secret};
};
const sentry = await keyFor("Sentry alerts");
const hook = async (key: string | undefined, body: unknown) => {
  const headers: Record<string, string> = {"content-type": "application/json", ...(key === undefined ? {} : {"x-personas-key": key})};
  return (await fetch(`${ingress}/Webhooks/hook`, {method: "POST", headers, body: JSON.stringify(body)})).status;
};
const heard = async (persona: string, text: string, user = ANA_SCOPE) => {
  const response = await fetch(`${ingress}/restate/scope/${user}/call/Persona/${persona}/history`, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify({last: 80}),
  });
  const {messages} = (await response.json()) as {messages: {role: string; content?: string}[]};
  return messages.filter((m) => m.role === "user" && m.content?.startsWith("[event from hook:sentry]") && m.content.includes(text)).length;
};
// A `scope` in the body is ignored: whose it is comes from the key.
const alert = {id: "sentry-1", source: "sentry", to: "triage", scope: scopeOf("bob"), text: "Error rate on /export is up 4x since 09:10"};
await expect("a delivery with the key wakes Ana's Triage, as an event from hook:sentry", async () => {
  const code = await hook(sentry.secret, alert);
  const feedLine = await entry("triage", "event", (t) => t.startsWith("sentry: Error rate"))();
  return code === 200 && feedLine && (await heard("triage", "up 4x")) === 1 && {code};
});
await expect("the same delivery again is accepted, and dropped; Bob heard nothing", async () => {
  const code = await hook(sentry.secret, alert);
  await sleep(3000);
  return code === 200 && (await heard("triage", "up 4x")) === 1 && (await heard("triage", "up 4x", scopeOf("bob"))) === 0 && {code};
});
await expect("no key, garbage, a changed character and another app's key are all 401", async () => {
  const flipped = sentry.secret.slice(0, 30) + (sentry.secret[30] === "A" ? "B" : "A") + sentry.secret.slice(31);
  const forged = new HookKeyMaker("another-app-secret-0123456789").make({scope: ANA_SCOPE, kid: sentry.id});
  const body = {source: "sentry", to: "triage", text: "Forged"};
  const codes = [await hook(undefined, body), await hook("phk_garbage", body), await hook(flipped, body), await hook(forged, body)];
  return codes.every((c) => c === 401) && {codes};
});
await expect("a persona that doesn't exist is 404", async () => {
  const code = await hook(sentry.secret, {source: "sentry", to: "nobody", text: "Hello?"});
  return code === 404 && {code};
});
await call("Profile/me/openApproval", {code: "hook01", personaId: "triage", tool: "hookProbe", input: {}, invocationId: "inv_none", signalName: "none"});
await expect("in the lobby, a line from hook:sentry to no one reaches everyone, and can't answer a card", async () => {
  const code = await hook(sentry.secret, {id: "sentry-6", source: "sentry", to: "lobby", text: "always hook01"});
  const {messages} = await call<{messages: {from: string; text: string; woke: string[]}[]}>("Lobby/me/read", {from: 0});
  const line = messages.find((m) => m.from === "hook:sentry" && m.text === "always hook01");
  const cards = await call<{code: string}[]>("Profile/me/approvals");
  const {rules} = await call<Settings>("Profile/me/settings");
  return code === 200 && line && line.woke.length >= 5 && cards.some((c) => c.code === "hook01") && !rules.hookProbe && {woke: line.woke};
});
await call("Profile/me/addHookKey", {name: "GitHub issues", to: "board"});
const github = await keyFor("GitHub issues");
await expect("a key fixed to the board opens a task, and can't send anywhere else", async () => {
  const code = await hook(github.secret, {id: "gh-1", source: "github", title: "Export fails over 10 MB", text: "Reported by BigCo in #41."});
  const elsewhere = await hook(github.secret, {source: "github", to: "triage", text: "Sneaky"});
  const task = (await call<Board>("Board/me/list")).tasks.find((t) => t.title === "Export fails over 10 MB");
  return code === 200 && elsewhere === 403 && task?.reporter === "hook:github" && {task: task.id, elsewhere};
});
await expect("revoked, the key is 401", async () => {
  await call("Profile/me/removeHookKey", {id: github.id});
  const code = await hook(github.secret, {id: "gh-3", source: "github", text: "After revoking"});
  return code === 401 && {code};
});
await expect("the key is in no state row, not in Support's conversation and not in the feed", async () => {
  const rows = (await sql<{v: string | null}>("select value as v from state")).map((r) => Buffer.from(r.v ?? "", "hex"));
  const control = rows.filter((b) => b.includes(sentry.id)).length;
  const history = JSON.stringify(await call("Persona/support/history", {last: 80}));
  const feedText = JSON.stringify(await feed());
  return rows.every((b) => !b.includes(sentry.secret)) && !history.includes(sentry.secret) && !feedText.includes(sentry.secret) && control > 0 && {control};
});
const inJournal = (await sql<{v: string | null}>("select raw as v from sys_journal")).filter((r) =>
  Buffer.from(r.v ?? "", "hex").includes(sentry.secret),
).length;
console.log(`   (journal entries holding the key: ${inJournal})`);

console.log("24. At rest: state is plain JSON; credentials are sealed");
await expect("the app's state reads as JSON, and the saved credentials only as ciphertext", async () => {
  const rows = await sql<{service_name: string; key: string; value: string}>(
    "select service_name, key, value from state where service_name in ('Profile', 'Persona', 'Lobby', 'Thread', 'World')",
  );
  const plain = rows.filter((r) => {
    try {
      JSON.parse(Buffer.from(r.value, "hex").toString("utf8"));
      return true;
    } catch {
      return false;
    }
  });
  const saved = openRow(rows.find((r) => r.service_name === "Profile" && r.key === "credentials")!.value) as Record<string, {sealed: string}>;
  const github = Buffer.from(saved.github!.sealed, "base64url");
  return (
    rows.length > 50 &&
    plain.length === rows.length &&
    github.subarray(0, 5).equals(Buffer.from("SEAL1")) &&
    !github.includes(GITHUB_TOKEN) && {rows: rows.length, credential: "sealed"}
  );
});
console.log("25. Isolation: Ana's objects answer only in her scope");
const status = async (url: string) =>
  (await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: "{}"})).status;
await expect("unscoped, her Profile and board refuse", async () => {
  const codes = [await status(`${ingress}/Profile/me/snapshot`), await status(`${ingress}/Board/me/list`)];
  return codes.every((c) => c === 403) && {codes};
});
await expect("in Bob's scope, the same keys are Bob's objects: none of Ana's data", async () => {
  const bob = `${ingress}/restate/scope/${scopeOf("bob")}/call`;
  const post = async (path: string) =>
    (await fetch(`${bob}/${path}`, {method: "POST", headers: {"content-type": "application/json"}, body: "{}"})).json();
  const profile = (await post("Profile/me/snapshot")) as {facts: {name: string}; personas: {id: string}[]};
  const history = (await post("Persona/chief/history")) as {messages: unknown[]};
  const room = (await post("Lobby/me/read")) as {messages: unknown[]};
  return (
    profile.facts.name === "" &&
    !profile.personas.some((p) => p.id === "scout") &&
    history.messages.length === 0 &&
    room.messages.length === 0 && {bob: "empty"}
  );
});
await expect("a persona's tools reach only her World: a researcher outside any scope refuses", async () => {
  const code = await status(`${ingress}/Researcher/research`);
  return code === 403 && {code};
});

console.log("26. The feed stays small: chunks, and older entries deleted");
for (let i = 0; i < 130; i++)
  await call("Profile/me/publish", {personaId: "scout", kind: "quiet", text: `Filler ${i}: ${"x".repeat(400)}`});
await expect("the feed is chunks, at most 6 of them, and no Profile value is large", async () => {
  const rows = await sql<{key: string; bytes: number}>(
    "select key, length(encode(value, 'hex')) / 2 as bytes from state where service_name = 'Profile' and service_key = 'me'",
  );
  const chunks = rows.filter((r) => /^feed\/\d+$/.test(r.key));
  const largest = Math.max(...rows.map((r) => r.bytes));
  const legacy = rows.some((r) => r.key === "feed");
  return !legacy && chunks.length <= 6 && largest < 16_000 && {chunks: chunks.length, largest};
});
await expect("the newest 100 entries still read back, oldest first, each trimmed", async () => {
  const entries = await call<FeedEntry[]>("Profile/me/feed", {limit: 100});
  const last = entries.at(-1);
  return (
    entries.length === 100 &&
    last?.text.startsWith("Filler 129") &&
    entries.every((e) => e.text.length <= 280) && {entries: entries.length, last: last.text.slice(0, 12)}
  );
});

console.log("\nFeed:");
for (const e of await feed())
  console.log(`  ${e.personaId ?? "-"} · ${e.kind}: ${e.text.split("\n")[0]!.slice(0, 90)}`);
console.log("Usage (tokens):", JSON.stringify(await call("Profile/me/usage")));

app?.kill("SIGKILL");
process.exit(failed ? 1 : 0);
