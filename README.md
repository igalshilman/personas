# Personas: an always-on team of agents on Restate

A team of agents that works for you in the background, like xAI's Grok Bot,
OpenAI's Dots, Meta's Muse or OpenBot. You set up personas once: a chief of
staff, a competitor scout, an issue triager. Routines, app events, Slack
threads and your messages wake them. They message each other, wait for each
other, and fan out to helper agents. Anything that others would see waits for
your approval.

Everything runs on [Restate](https://restate.dev) and
[`@restatedev/agentlib`](https://www.npmjs.com/package/@restatedev/agentlib),
with no queue, scheduler or database next to it.

It's a pnpm workspace of three packages:

- **`packages/agents`** (`@personas/agents`): the Restate app. The Profile,
  the personas, the lobby and the services they work through, on agentlib.
- **`packages/ui`** (`@personas/ui`): the phone web app. A server that signs
  users in and talks to Restate's ingress, and the React page it serves.
- **`packages/client`** (`@personas/client`): what the two share. The Restate
  contracts and their types, user scopes, sealing, the connector catalog, the
  MCP sign-in helpers, and `forUser`, a typed client for one user's objects.

The UI depends only on the client, never on the agents. Paths below are
relative to the package they're in.

## What it shows

| Product experience                                         | Restate building block                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| An account owns personas, apps, sinks and routines         | One `Profile` virtual object per user: single writer, no locks                           |
| Each persona has its own memory and conversation           | One `Persona` virtual object per persona; turns queue in Restate, one at a time          |
| Support (setup) and Scheduler (schedules) on every team        | Built-in personas, merged into the team on every read; only they get setup or schedule tools |
| A new persona starts on your question right away           | `createPersona` hands its `firstTask` to the `Requests` service; the report returns to Chief |
| A lobby where everyone talks, with @mentions               | One `Lobby` object per user: appends, then sends each woken persona its work one way |
| One place to see what changed                              | Personas report revisions to the Profile; `Profile.changes` is the single poll           |
| Each user's agents in their own Restate scope              | `scope(hash of the user)` on every call; a hook refuses any object call from another scope |
| Credentials are encrypted at rest                          | Sealed with AES-256-GCM under a key from `APP_SECRET`; the rest of state is plain JSON |
| "Paste your token" happens in a dialog, never in chat      | Support's turn waits on a signal; the UI seals what you type; only a tool's `restate.run` opens it |
| It remembers your preferences, and the team shares facts   | Notes in object state (the persona's, and the Profile's for the team), in every prompt   |
| "Every weekday at 8:00", "check back in 2 hours"           | Delayed messages to the Profile; a token retires replaced timers                         |
| The primary persona delegates and waits for reports        | Awaited RPC between objects: a call tree you can see in the Restate UI                   |
| Any persona hands work to teammates and moves on           | `Requests` service: `allSettled` over the teammates' turns, then one reply turn          |
| Research several things at once                            | `restate.allSettled` over `Researcher` invocations, each with its own journal            |
| "May I send this?" – Allow once / Always / Deny            | The turn waits on a durable signal; the Profile decides, expires after 30 min            |
| Your message takes priority over background work           | A shared handler steers the running turn                                                 |
| Stop now: delegated work stops too                         | Interrupt signal; child invocations are cancelled                                        |
| Each Slack thread is its own conversation                  | One `Thread` virtual object per thread: its own queue, next to the persona's             |
| Approve or Deny buttons; "stop" in the thread              | Button presses become `Profile.decide`; "stop" signals the thread's running turn         |
| A routine with nothing new stays quiet; a failure says why | `noUpdate` and `reportFailure` tools set how the turn ends                               |
| Slack and GitHub events wake the right persona             | Webhook services (Restate Cloud incoming webhooks), idempotent by delivery ID            |
| Any tool can wake a persona, post to the lobby or add a task | One webhook; its API key carries the user's scope under the app's Ed25519 signature |
| Updates reach Slack and your phone, even if one is down    | `Outbox` service: retries with backoff, gives up on client errors, pauses after 12 tries |
| Nothing happens twice after a crash                        | Model calls, tool calls and sends are journaled; a restart resumes where it stopped      |

## How it fits together

```mermaid
flowchart LR
  subgraph In
    Chat[Your chat]
    Hooks[Webhooks: Slack, GitHub, API keys]
  end
  Profile[(Profile/me)]
  Lobby[(Lobby/me)]
  subgraph Personas
    Chief[Persona/chief]
    Scout[Persona/scout]
    Triage[Persona/triage]
  end
  Thread[Thread/launch-ts]
  Requests[Requests: waits for replies]
  R1[Researcher] & R2[Researcher] & R3[Researcher]
  World[(World/me: sample GitHub issues, web)]
  Outbox[Outbox → Slack, phone]

  Chat --> Lobby
  Lobby -- "@mentions, or everyone" --> Chief & Scout & Triage
  Hooks -- events --> Profile
  Hooks -- mentions, thread replies --> Thread
  Profile -- routines, triggers --> Chief & Scout & Triage
  Chat --> Chief & Scout & Triage
  Chief -- ask, waits --> Scout & Triage
  Chief & Thread -- message --> Requests
  Requests -- one turn each, then replies --> Scout & Triage
  Scout -- research, in parallel --> R1 & R2 & R3
  Triage -- tools --> World
  R1 & R2 & R3 -- tools --> World
  Chief & Scout & Triage -- feed, approvals --> Profile
  Profile --> Outbox
```

Every object lives in its user's scope (see below), so keys don't name the user.

- **`Profile`** (`src/profile`), one per user (`me`). It holds the personas, the
  connected apps, sinks (where updates go), routines, event triggers, approval
  rules, pending approval cards, the activity feed and token usage. It only
  changes state and sends messages; it never waits on a persona, so the two
  can't wait on each other.
- **`Persona`** (`src/persona`) is keyed by the persona's ID. `deliver` runs one
  turn of a lasting conversation. Its tools are built per turn from the
  profile: an app's tools need the app connected **and** the persona granted
  it. Shared handlers answer during a turn: `chat` steers it, `interrupt`
  stops it, `status`, `history` and `memory` show it.
- **Notes.** `remember` saves a short note under a key, `forget` drops it.
  A persona's notes are state keys on its object; team notes (`team: true`),
  such as the user's home airport, are on the Profile. Both go into every
  prompt, marked as data and not instructions, so the model never has to look
  them up; that is why there are at most 32, of 500 characters each, as in
  OpenBot. A routine's result is kept on the persona after every run,
  without the model having to save it (`last-run/<routine>`; a quiet run
  passes what it found to `noUpdate`), and the next run sees it in its prompt
  to compare with.
  The conversation itself is kept too, and summarized past 100k tokens.
- **Coordination.** Two ways to give a teammate work. `ask` waits for the
  answer inside the turn; only the primary persona has it, and only for
  non-primary teammates, so these calls never form a cycle. `message` doesn't
  wait: any persona hands work to teammates and ends its turn. The `Requests`
  service (`src/requests.ts`) calls each teammate, waits for all of them with
  `allSettled`, and sends their reports back as one `[replies]` turn. No
  persona holds its object while it waits, so personas that message each other
  can't deadlock; a hop count from the turn (never from the model) ends chains
  after two messages. A persona with the `research` grant fans out to
  `Researcher` invocations.
- **The lobby** (`src/lobby.ts`) is one room per user. `@id` wakes only that
  persona; a message to no one reaches everyone, and a persona it isn't for
  calls `pass` and says nothing. A persona that's busy hears it as steering
  and answers with `say`; its queued copy is then skipped. Work that starts in
  the lobby keeps that origin as it's handed on, so whoever collects the
  replies answers there. Work done in the background (a teammate's request, a
  routine, an event) leaves one "Finished …" line in the room, written by the
  app, not the model.
- **The task board** (`src/board.ts`): a `Board` object per user, with
  Backlog, Doing and Done. A new task reaches every persona, in a turn that
  only decides: claim it or pass. Claims are handled one at a time, so exactly
  one persona gets it, and a claim brings a turn of its own to do the work. The
  assignee moves the task on and answers its conversation (a comment wakes
  it); its answers land on the task as comments. The reporter hears as it
  moves: the user through the feed, a persona when it's done. Each persona
  sees its open tasks in every prompt, and has `createTask`, `myTasks`,
  `readTask`, `moveTask` and `commentTask`.
- **Slack threads.** A message that mentions the app, a DM, or a reply in a
  thread it is in goes to a **`Thread`** object (`src/thread`) keyed
  `<channel>-<threadTs>`. The primary persona answers there, in the thread's
  own conversation: it books meetings itself, or `message`s the teammate that
  fits and posts the answer when it comes back. The thread reacts 👀, posts
  "Working on it…", and replaces it with the answer (the placeholder's
  timestamp is journaled, so the answer always edits the message the turn
  posted), then ✅, ❌ or ⏹.
  Notes the persona keeps there go to the persona's own object.
- **Quiet and failed runs.** A routine or event that finds nothing new calls
  `noUpdate`: the answer stays in the feed with no notification. Work that
  can't be done calls `reportFailure`, and the user hears why.
- **Approvals.** A tool that writes (`commentOnIssue`, `createIssue`, an MCP
  tool not marked read-only, ...) asks first. The Profile opens a card, routes it
  to the sinks that take decisions (and to the Slack thread it came from), and
  sets a 30-minute expiry. In Slack it has Allow once, Always allow and Deny
  buttons; typing `allow <code>`, `always <code>` or `deny <code>` works too.
  Only the owner's answer counts. The first of answer and expiry wins.
  "Always" saves a rule, so the next time needs no card.
- **`World`** (`src/world`) stands in for the connected apps, with sample
  data, so the demo needs no OAuth. With a real model, the `web` app is the
  real web instead (`src/persona/web.ts`): OpenAI's web search, or Tavily when
  `TAVILY_API_KEY` is set, and plain page reads. Each call is journaled, so a
  crash doesn't repeat a paid search. `SAMPLE_WEB=1` keeps the sample pages.
  Each app tool is an agentlib `serviceTool` over its contract: a journaled RPC.

## The scenario

`scripts/scenario.ts` plays it with a scripted model and stubs, and checks the outcomes:

1. Ana's profile: Chief (primary), Scout and Triage, three routines, a Slack trigger.
2. The morning brief runs. Chief asks Scout and Triage **in the same step**;
   Scout starts three researchers at once.
3. **The app is killed** while the researchers work, and started again. They
   finish; no page is fetched twice.
4. Triage answers a customer's bug on GitHub and asks before commenting.
   The card reaches Slack after two failed attempts (503).
5. Ana tells Triage to skip feature requests while it waits; the turn takes it.
6. Ana answers `always <code>` in Slack: the comment is posted once, the rule is
   saved, and Chief's brief arrives on her phone. A late second answer finds
   nothing to decide.
7. Mia writes "@scout what changed?" in #launch; the trigger wakes Scout, who
   answers from memory.
8. Scout's competitor check finds nothing new and ends quietly: no
   notification.
9. Scout's GitHub digest can't run (GitHub isn't one of its apps). The run fails
   with the reason, and Ana's phone hears about it.
10. Ana asks Chief what to know before a call. Chief `message`s Scout and
    Triage and ends its turn; their reports come back as one new turn.
11. Mia mentions the app in #launch. The thread gets 👀, Chief hands the
    question to Scout, and Scout's answer replaces "Working on it…". A reply
    in the thread needs no mention; in a thread the app was never in, it
    doesn't answer (the message still reaches the triggers).
12. Mia asks Chief to file a bug in a thread. The card in the thread has
    buttons; Mia's press is refused, Ana's files it.
13. Mia asks for another bug and says "stop" in the thread while the card
    waits: the turn stops, the card closes, nothing is filed.
14. Ana asks Chief for a persona that watches flight prices. Chief creates
    Travel, no card needed, and hands it her question as its first task; Travel's
    report comes back to Chief. Chief asks Scheduler, which sets Travel's routine.
15. Ana tells Chief to remember her home airport for everyone. It becomes a
    team note, and Travel answers with it without being told.
16. Scout's routine runs and Ana interrupts it: its researchers are cancelled.
    (Work handed on with `message` is not cancelled with the turn that sent it.)
17. Ana asks Support to let Scout use GitHub: it shows on her page, and `changes` moves.
18. The lobby. Scout's earlier work for Chief left a "Finished (for chief): …"
    line. "@scout …" brings Scout alone in. "Thanks!" to no one reaches
    everyone: Chief answers, the rest `pass` and post nothing (a standup works
    the same way, with everyone answering). "@chief Morning, team!": Chief
    brings Triage in with @triage.
19. A message to everyone while Scout's routine runs: the running turn hears
    it as steering, and the routine still finishes.
20. Guards: no persona takes a built-in's ID, and a chain of persona mentions
    stops after two hops, `@all` included.
21. Support asks for a GitHub token: a dialog, not a chat. Saved sealed; Scout
    reads a stub GitHub API with it, and the token is in no state row and no
    journal entry (searched as raw bytes, with a control that must be found).
22. An MCP server: adding it asks Ana first, then the app asks for the
    sign-in; Scout's read-only search runs freely, creating a note asks first,
    and the token is in no state row or journal entry.
23. The task board: a new task reaches every persona; Scout claims it, the rest
    pass, and a second claim loses. Only the user or the assignee moves it. A
    comment from Ana wakes Scout, which answers on the task and moves it to
    Done, and Ana hears it.
24. The generic webhook: Support makes an API key once Ana approves; a delivery
    wakes Triage, once, and a `scope` in the body changes nothing. No key,
    garbage, a changed character or another app's key is 401; a lobby line
    to no one reaches everyone, but can't answer a card; a key fixed to the board opens a task and nothing
    else; revoked, it's 401. The key is in no state row, chat or feed.
25. State is plain JSON; the saved credentials are only ciphertext.
26. Isolation: unscoped, or from another user's scope, Ana's Profile, personas
    lobby and board answer 403.
27. The feed stays small: chunks, the oldest deleted, each entry trimmed.

## Run it

Requires Node.js 24+, pnpm 12 and Restate 1.8 or later.

### Scripted, without keys

```sh
pnpm install
docker run -d --name restate -p 8080:8080 -p 9070:9070 docker.restate.dev/restatedev/restate:1.8.1
pnpm scenario http://localhost:8080 http://localhost:9070
```

The script starts the app on port 9080 and registers it. With a local
`restate-server` instead of Docker, set `APP_HOST=localhost`.

### With a model

```sh
cp env.example .env   # OPENAI_API_KEY; Slack/GitHub secrets for webhooks
cd packages/agents
node --env-file=../../.env --import tsx src/app.ts
restate deployments register http://localhost:9080
node --env-file=../../.env --import tsx scripts/setup.ts    # sample apps and Ana's profile
# Ana's objects answer only in her scope:
ANA=localhost:8080/restate/scope/$(node --import tsx -e 'import {scopeOf} from "@personas/client/scope"; console.log(scopeOf("ana"))')/call
curl $ANA/Profile/me/runNow --json '{"id": "morning-brief"}'
curl $ANA/Profile/me/feed --json '{}'
curl $ANA/Persona/scout/chat --json '{"text": "What changed with Northwind?"}'
```

In Restate Cloud, create incoming webhooks for `Webhooks/slack` and
`Webhooks/slackActions` (sync mode, for Slack's 3-second limit; the second is
the Slack app's interactivity URL) and `Webhooks/github`. `SLACK_BOT_USER` is
the app's Slack user ID, for mentions.

### The generic webhook

Any tool with an API key reaches the team through `Webhooks/hook`. Ask
Support for a key ("make a webhook key for Sentry, to Triage"); you approve,
then copy it from Settings → Webhook. The key never passes through the chat.

```http
POST /Webhooks/hook
x-personas-key: phk_…

{"to": "triage", "source": "sentry", "id": "evt-1", "text": "Error rate on /export is up 4x"}
```

The key says whose it is, and proves it, with no lookup:
`phk_` + base64url(version, scope, key ID, Ed25519 signature, CRC32).

1. Garbage fails without any crypto: the prefix, the length, the checksum.
2. The app's Ed25519 signature over version, scope and key ID. Only the app
   makes keys, so a key that verifies names its scope truthfully; a body
   can't name one. The key pair is derived from `APP_SECRET`: a new secret
   voids every key. Checking needs only the public key.
3. One shared read in that scope: the key isn't revoked, and where it may
   send. Every failure is the same 401.

`to` is a persona (an event turn, from `hook:sentry`), `lobby` (a line that
wakes whom it @mentions, or, mentioning no one, everyone, as your own lobby
messages do) or `board` (a new task, titled by `title` or the
text's first line); a key can be fixed to one. With an `id`, a redelivery is
dropped. A delivery never goes through the Profile's `ingest`, so it can't
answer an approval card. The secret isn't stored: the app derives it when you
copy it, sealed for the UI server. Restate does keep each delivery's headers,
the key among them, in its journal until the invocation's retention ends.

```sh
PERSONAS_HOOK_KEY=phk_… pnpm --filter @personas/client hook <url> triage sentry "Error rate up 4x"
```

Expose it as a Restate Cloud incoming webhook for `Webhooks/hook` (sync mode,
so the sender sees 401 or 404), or call the ingress directly.

### On Kubernetes, with Restate Cloud

With `RESTATE_CONNECT_KEY` set, the app connects to Restate Cloud itself
(`restate.connect`) instead of serving a port: the cluster needs no public
endpoint and no tunnel. The key, from Developers → Configure SDK, carries the
environment, its region and its signing key.

```sh
docker buildx build --platform linux/amd64 -t <registry>/personas:<tag> --push .
kubectl create namespace personas
kubectl -n personas create secret generic personas-env \
  --from-literal=OPENAI_API_KEY=... --from-literal=RESTATE_CONNECT_KEY=rstcloudv1_... \
  --from-literal=APP_SECRET=... --from-literal=CREDENTIALS_TRANSPORT_KEY=...
kubectl apply -f deploy/k8s.yaml   # with IMAGE filled in
restate deployments register connect://personas
RESTATE_AUTH_TOKEN=key_... pnpm --filter @personas/agents setup https://<env>.env.<region>.restate.cloud:8080
```

`NO_ROUTINES=1` turns every timer off, for a deployment where personas may act
only when asked. The manifest leaves it out: routines are Scheduler's, and each
one it creates asks you first.

The ingress still takes an API key. If the environment's server doesn't accept
`connect://` yet, register
`https://tunnel.<region>.restate.cloud:9080/<env id without env_>/personas/http/in-process/9080/`.

### From a phone

`packages/ui` is a small web app. Whoever signs in is a user, with their own
Profile, personas and lobby, set up the first time they sign in. Three ways in:

- **An invite link**, `/invite?code=...`, for each code in `UI_INVITES`. The
  guest gets a random silly name; removing the code signs them out, even on an
  open page.
- **Google**, for verified emails of one domain (`ALLOWED_DOMAIN`, default
  restate.dev), with `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and
  `PUBLIC_URL` (the callback is `<PUBLIC_URL>/auth/google/callback`).
- **A passcode**, `UI_PASSCODE`, for local testing: it signs in as `UI_DEV_EMAIL`.

The session is a cookie sealed with `UI_SESSION_SECRET`. You land in the lobby;
each persona joins with a wave. The top bar holds the views: You (the
connectors, MCP servers, team, schedules, always-allowed tools, triggers and
team notes), Approvals (also flagged in the header), the Lobby, the Board
(tap a task for its conversation) and Activity. Below it, in the lobby and in every chat, the team is a row of circles, each
in its own color and icon: tap one to open that persona's conversation.

The page (`src/web`) is React with the same pieces as the restatedev/agent
web UI: `@shadcn/react`'s message scroller, its message, bubble and marker
components and stylesheet, `lucide-react` icons and Source Sans 3. `pnpm
build` bundles it with esbuild into `src/dist`. Its server calls the
ingress with the typed client (`@restatedev/restate-sdk-clients`, as in
agentlib's lesson 18) and an API key, for the signed-in user's scope and a
fixed set of handlers.

How it stays current without reloading:

- Each persona reports to its user's Profile when its conversation changes
  (`Profile.changed`: a revision, the message count, busy or not). Only that
  it changed: the messages stay on the persona.
- `Profile.changes` is the one place to poll: a revision that moves with any
  persona, approval or feed change, and each persona's count.
- The UI server polls it while any page is connected. Each page holds a
  WebSocket and says which view it shows and how many of its messages it has;
  the server pushes the team when the revision moves, and only the newer
  messages of that view, read from that persona (`Persona.history`, `from` the
  page's count, or the newest `last` on first open) and kept for the next page.
- The page keeps each view and shows it right away when you switch. Sending,
  approving and loading older messages are plain HTTP calls. A page in the
  background disconnects, so nothing is polled for it.

```sh
pnpm build
UI_SESSION_SECRET=... UI_PASSCODE=... RESTATE_INGRESS_URL=http://localhost:8080 pnpm start:ui   # :3000
```

On Kubernetes, `deploy/ui.yaml` runs two copies on their own pods, behind a
GKE load balancer with a managed certificate; its BackendConfig lets a
WebSocket stay open for an hour. Their secret holds the API key, the transport
key and the sign-in secrets, never `APP_SECRET`.

### One scope per user

Each user's agents live in a Restate scope of their own (`agents/src/scope.ts`): their
Profile, personas, lobby, threads and sample apps, and every invocation between
them. The scope is a hash of the user ID. In another scope, the same key is a
different object, so a user's keys can't reach anyone else's. Calls don't
inherit their caller's scope, so every call goes through `inScope()`, and an
`isolation` hook on every service enforces it: a user's object answers only in
that user's scope (403 otherwise), and the services that work for a user only
inside a scope. From outside, call `restate/scope/<scope>/call/<Service>/<key>/<handler>`;
`scripts/setup.ts` and the scenario do.

### MCP servers

Support adds a remote MCP server by its URL (`addMcpServer`): it probes how the
server signs in, and when it needs a sign-in, the app's dialog opens and Support
waits. OAuth follows the MCP spec, with nothing registered by hand: the
server's protected-resource and authorization-server metadata, dynamic client
registration, and PKCE (`/oauth/mcp/start` on the UI server). The tokens are
sealed like any credential, and refreshed inside a journaled step when they
expire. Granted as `mcp:<id>`, the server's tools are listed live on each turn
(`agents/src/persona/mcp.ts`, on agentlib's `mcpTools`); tools the server doesn't mark
read-only ask the user first. `scripts/stub-mcp.ts` is a stand-in server with
OAuth, for trying it without a real service.

### Secrets and credentials

- **Only credentials are sealed.** Everything else in state (profiles,
  conversations, notes, the lobby) is plain JSON, readable in the Restate UI.
  Credentials are AES-256-GCM encrypted with a key derived from `APP_SECRET`
  (`agents/src/sealed.ts`). Sealing is deterministic, so a replayed write matches; a
  credential the app can't open fails the call. State an earlier version
  sealed still reads with the same `APP_SECRET`, and each object's `unseal`
  handler rewrites it as plain JSON. Connecting to Restate Cloud requires
  `APP_SECRET`.
- **Credentials never enter a chat.** Support's `requestCredential` opens a
  dialog in the app and waits, as an approval does. The UI server wraps what
  you type with `CREDENTIALS_TRANSPORT_KEY`; the Profile opens it in memory and
  seals it with a key derived from `APP_SECRET`, which the UI never has. A
  connector's tool fetches the sealed credential and opens it only inside its
  `restate.run`, so neither the model nor any journal holds it.
- **GitHub is real once it has a token** (`src/persona/github.ts`); until
  then it's the sample issues. OAuth works when the UI server has
  `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` and `PUBLIC_URL`
  (the callback is `<PUBLIC_URL>/oauth/callback`); otherwise the dialog takes a
  token.

## Layout

| Path                                | What it is                                                            |
| ----------------------------------- | --------------------------------------------------------------------- |
| `client/src/profile.ts`             | The Profile's contract and the account's types                        |
| `client/src/persona.ts`             | The persona's contract: work, turns, status                           |
| `client/src/lobby.ts`               | The lobby's contract                                                  |
| `client/src/board.ts`               | The task board's contract: tasks and their conversations              |
| `client/src/thread.ts`, `world.ts`  | The Slack thread's and the sample apps' contracts                     |
| `client/src/scope.ts`               | One Restate scope per user                                            |
| `client/src/seal.ts`                | AES-256-GCM sealing, for credentials and the session cookie           |
| `client/src/connectors.ts`          | The connector catalog                                                 |
| `client/src/mcp.ts`                 | How an MCP server signs in, and which of its tools are read-only      |
| `client/src/user.ts`                | `forUser`: one user's Profile, lobby and personas, from outside       |
| `agents/src/profile/`               | The account object, built-ins (Support, Scheduler), schedule times    |
| `agents/src/persona/`               | The persona object, one turn, its tools, the app tools, MCP, drafting |
| `agents/src/thread/`                | One Slack thread as its own conversation                              |
| `agents/src/requests.ts`            | Waits for teammates' replies to a `message`                           |
| `agents/src/lobby.ts`               | The lobby: one room per user, @mentions wake personas                 |
| `agents/src/board.ts`               | The task board: claims, moves, comments, the reporter's notifications |
| `agents/src/scope.ts`               | Calls that stay in the user's scope, and the hook that enforces it    |
| `agents/src/sealed.ts`              | Credentials sealed with `APP_SECRET`; the state serde                 |
| `agents/src/researcher.ts`          | A researcher: one topic, one invocation                               |
| `agents/src/world/`                 | Sample apps: GitHub issues and the web, until they're real            |
| `agents/src/outbox.ts`              | Delivery to Slack and webhooks, with retries                          |
| `agents/src/sources/`               | Slack and GitHub webhooks, and the generic signed one                 |
| `client/src/hook.ts`                | The webhook's API keys: making and checking them; the message body    |
| `client/scripts/hook.ts`            | Sends one delivery with an API key                                    |
| `agents/src/scripted-model.ts`      | Plays the scenario without a model key (`SCRIPTED_MODEL=1`)           |
| `agents/scripts/scenario.ts`        | The end-to-end run, including the kill                                |
| `agents/scripts/setup.ts`           | Loads the sample apps and Ana's profile                               |
| `agents/scripts/stub-mcp.ts`        | A stand-in MCP server with OAuth                                      |
| `ui/src/server.ts`                  | The UI server: sign-in, the WebSocket hub, credential and OAuth routes |
| `ui/src/web/`                       | The React page                                                        |

Not covered: timezones other than UTC. GitHub is sample issues until it has a
token, and the web is sample pages without a model key; MCP servers are real.
