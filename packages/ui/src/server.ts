// A small web app for the personas. People sign in with Google (a verified
// email of the allowed domain), an invite link (a guest with a silly name), or,
// for local testing, a passcode. Whoever signs in is a user: their own scope in
// Restate, with their Profile, personas and lobby, set up on first sign-in.
//
// The page talks to this server only; the server talks to Restate's ingress
// with the typed client, as in agentlib's lesson 18, and holds the API key. It
// exposes a fixed set of calls on the signed-in user's own objects, not a
// proxy: the Restate environment may host other services, and the key reaches
// all of them.
//
// How it stays fast: each user's Profile has one `changes` read with a revision
// that moves whenever a persona's conversation, the approvals, the feed or the
// lobby change. While any of a user's pages is connected, this server polls it;
// each page holds a WebSocket and says which view it shows and how much of it
// it has. When the revision moves, this server pushes the team, and for that
// view only what's new. It reads it from Restate once and keeps it for that
// user's other pages. What the page sends is Restate's own values, so any copy
// of this server can serve it.
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createServer, type IncomingMessage, type ServerResponse} from "node:http";
import {setTimeout as delay} from "node:timers/promises";
import {WebSocketServer, type WebSocket} from "ws";
import {connect, HttpCallError, rpc} from "@restatedev/restate-sdk-clients";
import type {Message} from "@restatedev/agentlib";
import {
  appKind,
  personaKey,
  profileContract,
  type Changes,
  type FeedEntry,
  type Settings,
} from "@personas/client/profile";
import {lobbyContract, type LobbyMessage} from "@personas/client/lobby";
import {taskStatus, type Task, type TaskComment} from "@personas/client/board";
import {CONNECTORS} from "@personas/client/connectors";
import {protectedResource, readOnlyTools} from "@personas/client/mcp";
import {Sealer} from "@personas/client/seal";
import {ME} from "@personas/client/scope";
import {forUser} from "@personas/client/user";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const apiKey = process.env.RESTATE_API_KEY;
const ingress = connect({
  url: process.env.RESTATE_INGRESS_URL ?? "http://localhost:8080",
  ...(apiKey ? {headers: {Authorization: `Bearer ${apiKey}`}} : {}),
});

/** Who may sign in: verified Google accounts of this domain. */
const DOMAIN = (process.env.ALLOWED_DOMAIN ?? "restate.dev").toLowerCase();
/** Seals the session cookie: who you are, and until when. */
const sessions = new Sealer(env("UI_SESSION_SECRET"), "session");
/** Wraps credentials on their way to the app, which alone can seal them for good. */
const transportKey = process.env.CREDENTIALS_TRANSPORT_KEY;
const transport = transportKey ? new Sealer(transportKey, "transport") : undefined;
const SESSION_DAYS = 7;

/** How often to read a user's `changes` while any of their pages is connected. */
const POLL_MS = 700;
/** How many messages a view opens with; older ones load on request. */
const TAIL = 40;
/** How many lobby messages this server keeps per user, as the lobby itself does. */
const ROOM_KEEP = 500;

// ---- One signed-in user: their objects in Restate, and what's read of them ----

type Conversation = {start: number; messages: Message[]};
const end = (c: Conversation) => c.start + c.messages.length;

/** A connected page: the view it shows, and what it has of it. */
type Page = {
  socket: WebSocket;
  account: Account;
  /** A persona ID, "lobby", "feed", "approvals" or "you". */
  view: string;
  /** How much of the view the page has: a message count (-1: none), or the feed entry. */
  have: number | string;
  revision: number;
  welcomed?: boolean;
  /** The page's updates, one at a time, so a view change and a poll don't interleave. */
  queue: Promise<void>;
};

class Account {
  readonly profile;
  readonly lobby;
  readonly board;
  readonly persona;
  readonly pages = new Set<Page>();
  private latest?: {changes: Changes; at: number};
  private reading?: Promise<Changes>;
  private conversations = new Map<string, Conversation>();
  private room?: {start: number; messages: LobbyMessage[]};
  private settings?: {revision: number; value: Settings};
  private tasks?: {revision: number; value: Task[]};
  private feed: {lastFeed?: string; entries: FeedEntry[]} = {entries: []};
  private provisioned?: Promise<boolean>;
  private polling = false;

  /** Every call of this user's goes into their scope: no other user's objects answer there. */
  readonly scoped;
  constructor(readonly user: string) {
    ({scoped: this.scoped, profile: this.profile, lobby: this.lobby, board: this.board, persona: this.persona} =
      forUser(ingress, user));
  }

  /** The user's team, set up the first time they sign in. */
  ensure(name: string): Promise<boolean> {
    this.provisioned ??= this.profile.provision({name}).catch((error) => {
      this.provisioned = undefined;
      throw error;
    });
    return this.provisioned;
  }

  /** The user's changes, read at most once per POLL_MS by all their pages. */
  changes(maxAgeMs = POLL_MS): Promise<Changes> {
    if (this.latest && Date.now() - this.latest.at < maxAgeMs) return Promise.resolve(this.latest.changes);
    this.reading ??= this.profile
      .changes()
      .then((changes) => {
        this.latest = {changes, at: Date.now()};
        return changes;
      })
      .finally(() => (this.reading = undefined));
    return this.reading;
  }

  /** A persona's messages from `from` up to `count`, reading only past what's kept. */
  async messagesFrom(id: string, from: number, count: number | undefined) {
    let c = this.conversations.get(id);
    if (!c || from < c.start || from > end(c)) {
      c = {start: from, messages: []};
      this.conversations.set(id, c);
    }
    while (count === undefined || end(c) < count) {
      const page = await this.persona(id).history({from: end(c), limit: 100});
      const pageStart = page.next - page.messages.length;
      // Another request may have read some of the same page meanwhile.
      if (page.next > end(c)) c.messages.push(...page.messages.slice(end(c) - pageStart));
      if (count === undefined || page.messages.length < 100) break;
    }
    return c.messages.slice(from - c.start);
  }

  /** A persona's newest TAIL messages, for a view opening for the first time. */
  async tail(id: string, count: number | undefined) {
    const c = this.conversations.get(id);
    const from = count === undefined ? -1 : Math.max(0, count - TAIL);
    if (c && from >= c.start) return {start: from, messages: await this.messagesFrom(id, from, count)};
    const page = await this.persona(id).history({last: TAIL});
    const start = page.next - page.messages.length;
    this.conversations.set(id, {start, messages: [...page.messages]});
    return {start, messages: page.messages};
  }

  /** The lobby from `from` up to `count`; -1 for its newest TAIL. */
  async lobbyFrom(from: number, count: number) {
    const roomEnd = () => (this.room ? this.room.start + this.room.messages.length : 0);
    if (!this.room || (from >= 0 && from < this.room.start)) {
      const page = await this.lobby.read(from < 0 ? {limit: TAIL} : {from});
      this.room = {start: page.next - page.messages.length, messages: page.messages};
    }
    while (roomEnd() < count) {
      const page = await this.lobby.read({from: roomEnd()});
      if (!page.messages.length) break;
      this.room.messages.push(...page.messages.slice(roomEnd() - (page.next - page.messages.length)));
    }
    const start = from < 0 ? Math.max(this.room.start, count - TAIL) : from;
    const messages = this.room.messages.slice(start - this.room.start);
    // Keep the newest ROOM_KEEP: a page asking for older ones reads them again.
    const over = this.room.messages.length - ROOM_KEEP;
    if (over > 0) {
      this.room.messages.splice(0, over);
      this.room.start += over;
    }
    return {start, messages};
  }

  async settingsAt(revision: number) {
    if (this.settings?.revision !== revision)
      this.settings = {revision, value: await this.profile.settings()};
    return this.settings.value;
  }

  /** The board's tasks as of its revision: read once per change, for all of this user's pages. */
  async tasksAt(revision: number) {
    if (this.tasks?.revision !== revision) this.tasks = {revision, value: (await this.board.list()).tasks};
    return this.tasks.value;
  }

  async feedAt(lastFeed: string | undefined) {
    if (this.feed.lastFeed !== lastFeed || !this.feed.entries.length)
      this.feed = {lastFeed, entries: await this.profile.feed({limit: 50})};
    return this.feed.entries;
  }

  /** A persona of this user, so a request can't address anyone else's objects. */
  async knownPersona(id: unknown): Promise<string> {
    const known = (c: Changes) => c.personas.some((p) => p.id === id);
    if (typeof id === "string" && (known(await this.changes(10_000)) || known(await this.changes(0))))
      return id;
    throw new BadRequest("Unknown persona");
  }

  /** Polls `changes` while any of this user's pages is connected; stops with the last. */
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      while (this.pages.size) {
        try {
          const c = await this.changes(0);
          for (const page of this.pages) enqueue(page, () => update(page, c));
        } catch (error) {
          console.error(error);
        }
        await delay(POLL_MS);
      }
    } finally {
      this.polling = false;
    }
  }
}

const accounts = new Map<string, Account>();
function accountOf(user: string): Account {
  let account = accounts.get(user);
  if (!account) accounts.set(user, (account = new Account(user)));
  return account;
}

// ---- Pushing to pages ----

const send = (page: Page, message: unknown) => page.socket.send(JSON.stringify(message));

/** Pushes what the page lacks: the team if the revision moved, and its view past what it has. */
async function update(page: Page, c: Changes, opening = false) {
  const {account} = page;
  const moved = page.revision !== c.revision;
  if (moved) {
    page.revision = c.revision;
    send(page, {
      type: "team",
      revision: c.revision,
      personas: c.personas.map(({id, name, primary, busy}) => ({id, name, primary, busy: !!busy})),
      credentialRequests: c.credentialRequests,
      oauth: oauthConnectors(),
      approvals: c.approvals.map(({code, personaId, tool, input, expiresAt}) => ({
        code,
        personaId,
        tool,
        input,
        expiresAt,
      })),
    });
  }
  if (page.view === "you") {
    if (moved || opening) send(page, {type: "settings", settings: await account.settingsAt(c.revision)});
    return;
  }
  if (page.view === "approvals") return;
  if (page.view === "lobby") {
    if (typeof page.have !== "number" || (page.have >= 0 && c.lobby <= page.have)) return;
    const {start, messages} = await account.lobbyFrom(page.have, c.lobby);
    send(page, {type: "lobby", start, messages});
    page.have = start + messages.length;
    return;
  }
  if (page.view === "board") {
    if (page.have === c.board) return;
    send(page, {type: "board", revision: c.board, tasks: await account.tasksAt(c.board)});
    page.have = c.board;
    return;
  }
  if (page.view.startsWith("task:")) {
    if (page.have === c.board) return;
    const found = await account.board.read({id: page.view.slice(5)});
    if (found) send(page, {type: "task", revision: c.board, ...found});
    page.have = c.board;
    return;
  }
  if (page.view === "feed") {
    const last = c.lastFeed ?? "";
    // Opening an empty feed: the page still needs to hear that it's empty.
    if (page.have === last && !(opening && last === "")) return;
    send(page, {type: "feed", last, entries: await account.feedAt(c.lastFeed)});
    page.have = last;
    return;
  }
  const p = c.personas.find((p) => p.id === page.view);
  if (!p || typeof page.have !== "number") return;
  const view = page.view;
  if (page.have < 0) {
    const {start, messages} = await account.tail(view, p.messages);
    send(page, {type: "conversation", id: view, start, messages});
    page.have = start + messages.length;
    return;
  }
  // A persona that hasn't reported a count yet: read once when the view opens.
  if (p.messages === undefined ? !opening : p.messages <= page.have) return;
  const messages = await account.messagesFrom(view, page.have, p.messages);
  if (!messages.length) return;
  send(page, {type: "conversation", id: view, start: page.have, messages});
  page.have += messages.length;
}

function enqueue(page: Page, work: () => Promise<void>) {
  page.queue = page.queue.then(work).catch((error) => {
    console.error(error);
    send(page, {type: "error", message: "Restate is unreachable"});
  });
}

const sockets = new WebSocketServer({noServer: true, maxPayload: 4096});
sockets.on("connection", (socket: WebSocket, session: Session) => {
  const account = accountOf(session.email);
  const page: Page = {socket, account, view: "", have: -1, revision: -1, queue: Promise.resolve()};
  account.pages.add(page);
  // Keeps the connection open through the load balancer and NATs, and closes it
  // once the session ends: expired, or the guest's invite revoked.
  const ping = setInterval(() => (valid(session) ? socket.ping() : socket.close(4401, "Signed out")), 25_000);
  socket.on("close", () => {
    clearInterval(ping);
    account.pages.delete(page);
  });
  socket.on("message", (data) => {
    let message: {type?: unknown; view?: unknown; have?: unknown};
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (message.type !== "view" || typeof message.view !== "string") return;
    const {view, have} = message;
    // The page tells what it has of the view it opens: only the rest comes back.
    enqueue(page, async () => {
      await account.ensure(session.name);
      // Opening the lobby: every persona not in the room yet joins it.
      if (view === "lobby" && !page.welcomed) {
        page.welcomed = true;
        account.scoped.sendClient(lobbyContract, ME).welcome();
      }
      page.view = view;
      page.have =
        view === "feed"
          ? typeof have === "string" ? have : ""
          : Number.isInteger(have) ? (have as number) : -1;
      await update(page, await account.changes(), true);
    });
  });
  void account.poll();
});

// ---- Sign-in ----

/** Who's signed in, sealed in the session cookie. An invited guest carries their invite. */
type Session = {email: string; name: string; exp: number; invite?: string};

// ---- Invites: a code from UI_INVITES signs a colleague in as a guest ----

const ADJECTIVES = ["Wobbly", "Sneaky", "Fluffy", "Grumpy", "Sparkly", "Dizzy", "Bouncy", "Sleepy", "Cheeky", "Jolly", "Clumsy", "Zesty", "Fuzzy", "Peppy", "Quirky", "Snazzy"];
const ANIMALS = ["Otter", "Penguin", "Llama", "Narwhal", "Capybara", "Platypus", "Axolotl", "Hedgehog", "Walrus", "Lemur", "Puffin", "Wombat", "Quokka", "Sloth", "Yak", "Gecko"];

/** A code's fingerprint: what a session keeps, never the code itself. */
const inviteId = (code: string) => createHash("sha256").update(`invite:${code}`).digest("hex").slice(0, 12);
const invites = () =>
  new Set((process.env.UI_INVITES ?? "").split(",").map((c) => c.trim()).filter((c) => c.length >= 8).map(inviteId));
/** The same code is the same guest on every device: their name and user ID come from it. */
function guest(code: string) {
  const id = inviteId(code);
  const n = parseInt(id.slice(0, 8), 16);
  const name = `${ADJECTIVES[n % ADJECTIVES.length]} ${ANIMALS[Math.floor(n / ADJECTIVES.length) % ANIMALS.length]}`;
  return {id, name, email: `${name.toLowerCase().replace(" ", "-")}-${id.slice(8)}@guests.personas`};
}
const SESSION = "personas_session";
const OAUTH_NONCE = "personas_oauth";

function cookies(request: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}

const allowed = (email: string) => email.toLowerCase().endsWith(`@${DOMAIN}`);

function sessionOf(request: IncomingMessage): Session | undefined {
  const sealed = cookies(request)[SESSION];
  if (!sealed) return undefined;
  try {
    const session = sessions.openText<Session>(sealed);
    return valid(session) ? session : undefined;
  } catch {
    return undefined;
  }
}

/** Not expired, and still let in: a guest while their invite is in UI_INVITES. */
function valid(session: Session): boolean {
  if (session.exp <= Date.now()) return false;
  return session.invite ? invites().has(session.invite) : allowed(session.email);
}

const secure = (request: IncomingMessage) => (request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "");

function signIn(request: IncomingMessage, response: ServerResponse, email: string, name: string, invite?: string) {
  const session: Session = {email: email.toLowerCase(), name, exp: Date.now() + SESSION_DAYS * 86_400_000, ...(invite ? {invite} : {})};
  response
    .writeHead(303, {
      Location: "/",
      "Set-Cookie": [
        `${SESSION}=${sessions.sealText(session)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}${secure(request)}`,
        `${OAUTH_NONCE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure(request)}`,
      ],
    })
    .end();
}

/** Google, when this server has an OAuth client for it (GOOGLE_CLIENT_ID, _SECRET, PUBLIC_URL). */
function googleApp() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const base = process.env.PUBLIC_URL;
  if (!clientId || !clientSecret || !base) return undefined;
  return {
    clientId,
    clientSecret,
    authorize: process.env.GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth",
    token: process.env.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token",
    issuers: (process.env.GOOGLE_ISSUER ?? "https://accounts.google.com,accounts.google.com").split(","),
    redirect: `${base.replace(/\/$/, "")}/auth/google/callback`,
  };
}

/** To Google's sign-in, with a state only this browser can bring back. */
function googleStart(request: IncomingMessage, response: ServerResponse) {
  const app = googleApp();
  if (!app) return response.writeHead(303, {Location: "/?signin=unavailable"}).end();
  const nonce = randomUUID();
  const to = new URL(app.authorize);
  to.searchParams.set("client_id", app.clientId);
  to.searchParams.set("redirect_uri", app.redirect);
  to.searchParams.set("response_type", "code");
  to.searchParams.set("scope", "openid email profile");
  to.searchParams.set("hd", DOMAIN);
  to.searchParams.set("prompt", "select_account");
  to.searchParams.set("state", sessions.sealText({nonce, at: Date.now()}));
  response
    .writeHead(303, {
      Location: to.toString(),
      "Set-Cookie": `${OAUTH_NONCE}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure(request)}`,
    })
    .end();
}

/**
 * Back from Google: the code becomes an ID token, straight from Google's token
 * endpoint over TLS with this server's client secret, so its claims can be
 * taken as Google's. Only a verified email of the domain gets in.
 */
async function googleCallback(url: URL, request: IncomingMessage, response: ServerResponse) {
  const app = googleApp();
  if (!app) throw new Error("Google sign-in is not configured");
  const state = sessions.openText<{nonce: string; at: number}>(url.searchParams.get("state") ?? "");
  if (Date.now() - state.at > 10 * 60_000 || state.nonce !== cookies(request)[OAUTH_NONCE])
    throw new Error("Stale or foreign sign-in state");
  const exchange = await fetch(app.token, {
    method: "POST",
    headers: {Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code: url.searchParams.get("code") ?? "",
      grant_type: "authorization_code",
      redirect_uri: app.redirect,
    }),
  });
  const idToken = ((await exchange.json()) as {id_token?: string}).id_token;
  if (!exchange.ok || !idToken) throw new Error(`Google's token exchange failed (${exchange.status})`);
  const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as {
    iss: string;
    aud: string;
    exp: number;
    email?: string;
    email_verified?: boolean;
    hd?: string;
    name?: string;
  };
  const ok =
    app.issuers.includes(claims.iss) &&
    claims.aud === app.clientId &&
    claims.exp * 1000 > Date.now() &&
    claims.email_verified === true &&
    typeof claims.email === "string" &&
    allowed(claims.email) &&
    claims.hd?.toLowerCase() === DOMAIN;
  if (!ok) return response.writeHead(303, {Location: "/?denied=1"}).end();
  signIn(request, response, claims.email!, claims.name || claims.email!.split("@")[0]!);
}

// ---- API ----

class BadRequest extends Error {}
type Body = Record<string, unknown>;
type Route = (input: {body: Body; url: URL; account: Account; session: Session}) => Promise<unknown>;

const text = (value: unknown, max = 4000) => {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new BadRequest("Expected text");
  return value.trim();
};
/** A client-made ID: a retry from a flaky connection reuses it, so it's sent once. */
const requestId = (value: unknown) => {
  if (typeof value !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(value))
    throw new BadRequest("Expected a request ID");
  return value;
};
const int = (value: string | null, fallback: number) => {
  const n = Number(value ?? fallback);
  return Number.isInteger(n) ? n : fallback;
};

const routes: Record<string, Route> = {
  /** Who's signed in. 401 when nobody is: the page shows the sign-in. */
  "GET /api/session": async ({session}) => ({email: session.email, name: session.name}),
  // A credential, typed into the app's dialog. Wrapped here with the transport
  // key, so Restate only ever holds it sealed; this server keeps no copy.
  "POST /api/credential": async ({body, account}) => {
    // An MCP server's token: saved sealed, then its read-only tools read with it.
    if (typeof body.connector === "string" && body.connector.startsWith("mcp:")) {
      const id = body.connector.slice(4);
      const server = (await account.profile.settings()).mcpServers.find((m) => m.id === id);
      if (!server) throw new BadRequest("Unknown MCP server");
      const token = text(((body.values ?? {}) as Record<string, unknown>).token, 4000);
      const info = await account.profile.saveMcpCredential({id, wrapped: wrap({token}), via: "token"});
      await learnReadOnly(account, server.id, server.url, token);
      return info;
    }
    const connector = appKind.safeParse(body.connector);
    const fields = connector.success ? CONNECTORS[connector.data].credential?.fields : undefined;
    if (!fields) throw new BadRequest("That connector takes no credential");
    const values = (body.values ?? {}) as Record<string, unknown>;
    const clean: Record<string, string> = {};
    for (const f of fields) clean[f.key] = text(values[f.key], 2000);
    return account.profile.saveCredential({connector: connector.data!, wrapped: wrap(clean), via: "token"});
  },
  "POST /api/credential/cancel": async ({body, account}) =>
    account.profile.cancelCredentialRequest({code: text(body.code, 40)}),
  "POST /api/credential/forget": async ({body, account}) => {
    const connector = appKind.safeParse(body.connector);
    if (!connector.success) throw new BadRequest("Unknown connector");
    return account.profile.forgetCredential({connector: connector.data});
  },
  "POST /api/mcp/remove": async ({body, account}) => account.profile.removeMcpServer({id: text(body.id, 40)}),
  "POST /api/mcp/forget": async ({body, account}) => account.profile.forgetMcpCredential({id: text(body.id, 40)}),
  /** Older messages, for scrolling up: the ones before `before`. */
  "GET /api/older": async ({url, account}) => {
    const id = await account.knownPersona(url.searchParams.get("persona"));
    const before = Math.max(0, int(url.searchParams.get("before"), 0));
    const from = Math.max(0, before - TAIL);
    const page = await account.persona(id).history({from, limit: before - from});
    return {start: from, messages: page.messages};
  },
  "POST /api/chat": async ({body, account}) => {
    const id = await account.knownPersona(body.persona);
    return account
      .persona(id)
      .chat({text: text(body.text)}, rpc.opts({idempotencyKey: `ui-chat-${requestId(body.id)}`}));
  },
  "POST /api/interrupt": async ({body, account}) => {
    const id = await account.knownPersona(body.persona);
    return account.persona(id).interrupt({reason: "Stopped by the user."});
  },
  "POST /api/lobby": async ({body, account}) =>
    account.lobby.post(
      {from: "user", text: text(body.text), hops: 0},
      rpc.opts({idempotencyKey: `ui-lobby-${requestId(body.id)}`}),
    ),
  "POST /api/task": async ({body, account}) =>
    account.board.create({title: text(body.title, 120), description: typeof body.description === "string" ? body.description.slice(0, 4000) : "", reporter: "user"}),
  "POST /api/task/comment": async ({body, account}) =>
    account.board.comment({id: text(body.id, 20), from: "user", text: text(body.text, 8000), hops: 0}),
  "POST /api/task/move": async ({body, account}) => {
    const status = taskStatus.safeParse(body.status);
    if (!status.success) throw new BadRequest("Expected backlog, doing or done");
    await account.board.move({id: text(body.id, 20), status: status.data, by: "user"});
    return {};
  },
  "POST /api/task/assign": async ({body, account}) => {
    await account.board.assign({id: text(body.id, 20), to: await account.knownPersona(body.to), by: "user"});
    return {};
  },
  "POST /api/connector": async ({body, account}) => {
    const kind = appKind.safeParse(body.kind);
    if (!kind.success) throw new BadRequest("Unknown connector");
    if (body.connected === true) await account.profile.connectApp({kind: kind.data});
    else await account.profile.disconnectApp({kind: kind.data});
    return {};
  },
  "POST /api/schedule/cancel": async ({body, account}) =>
    account.profile.cancelSchedule({id: text(body.id, 80)}),
  "POST /api/rule": async ({body, account}) => {
    if (body.rule !== "allow" && body.rule !== "ask") throw new BadRequest("Expected allow or ask");
    await account.profile.setRule({tool: text(body.tool, 80), rule: body.rule});
    return {};
  },
  "POST /api/note/forget": async ({body, account}) => account.profile.note({key: text(body.key, 80)}),
  /** The app seals a webhook key's secret for this server; it opens it for the page. */
  "POST /api/hook-key/secret": async ({body, account}) => {
    if (!transport) throw new Error("CREDENTIALS_TRANSPORT_KEY is not set");
    const {sealed} = await account.profile.hookSecret({id: text(body.id, 40)});
    return {secret: transport.openText<{secret: string}>(sealed).secret};
  },
  "POST /api/hook-key/remove": async ({body, account}) => account.profile.removeHookKey({id: text(body.id, 40)}),
  "POST /api/decide": async ({body, account}) => {
    const choice = body.choice;
    if (choice !== "once" && choice !== "always" && choice !== "deny")
      throw new BadRequest("Expected once, always or deny");
    return account.profile.decide(
      {code: text(body.code, 64), choice},
      rpc.opts({idempotencyKey: `ui-decide-${requestId(body.id)}`}),
    );
  },
};

// ---- Credentials and connector OAuth ----

function wrap(values: Record<string, unknown>): string {
  if (!transport) throw new Error("CREDENTIALS_TRANSPORT_KEY is not set");
  return transport.sealText(values);
}

/** An OAuth app per connector, from this server's env: GITHUB_OAUTH_CLIENT_ID and _SECRET. */
function oauthApp(kind: string) {
  const info = (CONNECTORS as Record<string, (typeof CONNECTORS)[keyof typeof CONNECTORS]>)[kind]?.oauth;
  const upper = kind.toUpperCase();
  const clientId = process.env[`${upper}_OAUTH_CLIENT_ID`];
  const clientSecret = process.env[`${upper}_OAUTH_CLIENT_SECRET`];
  const base = process.env.PUBLIC_URL;
  if (!info || !clientId || !clientSecret || !base) return undefined;
  return {
    clientId,
    clientSecret,
    authorize: process.env[`${upper}_OAUTH_AUTHORIZE_URL`] ?? info.authorize,
    token: process.env[`${upper}_OAUTH_TOKEN_URL`] ?? info.token,
    scope: info.scope,
    redirect: `${base.replace(/\/$/, "")}/oauth/callback`,
  };
}
const oauthConnectors = () => Object.keys(CONNECTORS).filter((k) => oauthApp(k));

/** The state parameter: sealed, so it can't be forged, and tied to this user. */
function oauthStart(url: URL, session: Session): string {
  const connector = url.searchParams.get("connector") ?? "";
  const app = oauthApp(connector);
  if (!app || !transport) throw new Error(`No OAuth app for ${connector}`);
  const state = transport.sealText({connector, at: Date.now(), user: session.email, nonce: randomUUID()});
  const to = new URL(app.authorize);
  to.searchParams.set("client_id", app.clientId);
  to.searchParams.set("redirect_uri", app.redirect);
  to.searchParams.set("scope", app.scope);
  to.searchParams.set("state", state);
  return to.toString();
}

async function oauthCallback(url: URL, session: Session): Promise<string> {
  if (!transport) throw new Error("CREDENTIALS_TRANSPORT_KEY is not set");
  const state = transport.openText<{connector: string; at: number; user: string}>(url.searchParams.get("state") ?? "");
  if (Date.now() - state.at > 10 * 60_000 || state.user !== session.email)
    throw new Error("Stale or foreign OAuth state");
  const app = oauthApp(state.connector);
  const kind = appKind.safeParse(state.connector);
  if (!app || !kind.success) throw new Error("No OAuth app");
  const response = await fetch(app.token, {
    method: "POST",
    headers: {Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code: url.searchParams.get("code") ?? "",
      redirect_uri: app.redirect,
    }),
  });
  const token = ((await response.json()) as {access_token?: string}).access_token;
  if (!response.ok || !token) throw new Error(`The token exchange failed (${response.status})`);
  await accountOf(session.email).profile.saveCredential({connector: kind.data, wrapped: wrap({token}), via: "oauth"});
  return `/?connected=${kind.data}`;
}

// ---- MCP OAuth: discovery, dynamic client registration, PKCE ----

/** Which of the server's tools are read-only, read with the fresh token; best effort. */
async function learnReadOnly(account: Account, id: string, url: string, token: string) {
  try {
    await account.profile.setMcpReadOnly({id, readOnly: await readOnlyTools(url, token)});
  } catch (error) {
    console.error("Couldn't read the MCP server's tools:", error);
  }
}

/** The authorization server's metadata (RFC 8414), or OpenID's. */
async function authorizationServer(issuer: string) {
  const u = new URL(issuer);
  const path = u.pathname === "/" ? "" : u.pathname;
  for (const candidate of [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
  ]) {
    const response = await fetch(candidate, {headers: {Accept: "application/json"}}).catch(() => undefined);
    if (!response?.ok) continue;
    const body = (await response.json().catch(() => undefined)) as
      | {authorization_endpoint?: string; token_endpoint?: string; registration_endpoint?: string; scopes_supported?: string[]}
      | undefined;
    if (body?.authorization_endpoint && body.token_endpoint) return body;
  }
  throw new Error(`No OAuth metadata at ${issuer}`);
}

const mcpRedirect = () => `${(process.env.PUBLIC_URL ?? "").replace(/\/$/, "")}/oauth/mcp/callback`;

/** To the MCP server's sign-in, as a client it registered just now. */
async function mcpOauthStart(url: URL, session: Session): Promise<string> {
  if (!transport || !process.env.PUBLIC_URL) throw new Error("OAuth needs CREDENTIALS_TRANSPORT_KEY and PUBLIC_URL");
  const id = url.searchParams.get("server") ?? "";
  const server = (await accountOf(session.email).profile.settings()).mcpServers.find((m) => m.id === id);
  if (!server) throw new Error(`No MCP server ${id}`);
  const resource = await protectedResource(server.url);
  const issuer = resource?.authorization_servers?.[0];
  if (!issuer) throw new Error(`${server.name} doesn't publish OAuth metadata`);
  const as = await authorizationServer(issuer);
  // Dynamic client registration: no app to register with the service by hand.
  if (!as.registration_endpoint) throw new Error(`${server.name} doesn't allow client registration`);
  const registered = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: {"Content-Type": "application/json", Accept: "application/json"},
    body: JSON.stringify({
      client_name: "Personas",
      redirect_uris: [mcpRedirect()],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const client = (await registered.json()) as {client_id?: string; client_secret?: string};
  if (!registered.ok || !client.client_id) throw new Error(`Client registration failed (${registered.status})`);
  const verifier = randomBytes(32).toString("base64url");
  const state = transport.sealText({
    kind: "mcp",
    id,
    user: session.email,
    at: Date.now(),
    verifier,
    clientId: client.client_id,
    clientSecret: client.client_secret,
    tokenEndpoint: as.token_endpoint,
    resource: server.url,
    nonce: randomUUID(),
  });
  const to = new URL(as.authorization_endpoint!);
  to.searchParams.set("response_type", "code");
  to.searchParams.set("client_id", client.client_id);
  to.searchParams.set("redirect_uri", mcpRedirect());
  to.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  to.searchParams.set("code_challenge_method", "S256");
  to.searchParams.set("state", state);
  to.searchParams.set("resource", server.url);
  if (as.scopes_supported?.length) to.searchParams.set("scope", as.scopes_supported.join(" "));
  return to.toString();
}

/** Back from the MCP server's sign-in: the code becomes tokens, saved sealed. */
async function mcpOauthCallback(url: URL, session: Session): Promise<string> {
  if (!transport) throw new Error("CREDENTIALS_TRANSPORT_KEY is not set");
  const state = transport.openText<{
    kind: string;
    id: string;
    user: string;
    at: number;
    verifier: string;
    clientId: string;
    clientSecret?: string;
    tokenEndpoint: string;
    resource: string;
  }>(url.searchParams.get("state") ?? "");
  if (state.kind !== "mcp" || Date.now() - state.at > 10 * 60_000 || state.user !== session.email)
    throw new Error("Stale or foreign OAuth state");
  const response = await fetch(state.tokenEndpoint, {
    method: "POST",
    headers: {Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: url.searchParams.get("code") ?? "",
      redirect_uri: mcpRedirect(),
      client_id: state.clientId,
      code_verifier: state.verifier,
      resource: state.resource,
      ...(state.clientSecret ? {client_secret: state.clientSecret} : {}),
    }),
  });
  const tokens = (await response.json()) as {access_token?: string; refresh_token?: string; expires_in?: number};
  if (!response.ok || !tokens.access_token) throw new Error(`The token exchange failed (${response.status})`);
  const account = accountOf(session.email);
  await account.profile.saveMcpCredential({
    id: state.id,
    via: "oauth",
    wrapped: wrap({
      accessToken: tokens.access_token,
      ...(tokens.refresh_token ? {refreshToken: tokens.refresh_token} : {}),
      ...(tokens.expires_in ? {expiresAt: Date.now() + tokens.expires_in * 1000} : {}),
      tokenEndpoint: state.tokenEndpoint,
      clientId: state.clientId,
      ...(state.clientSecret ? {clientSecret: state.clientSecret} : {}),
      resource: state.resource,
    }),
  });
  await learnReadOnly(account, state.id, state.resource, tokens.access_token);
  return `/?connected=mcp-${state.id}`;
}

// ---- Serving ----

const page = await readFile(new URL("index.html", import.meta.url));

/** The built page (`pnpm build:ui`): app.js, app.css and their fonts. Only those names. */
const DIST = new URL("dist/", import.meta.url);
const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};
async function asset(pathname: string): Promise<{body: Buffer; type: string; immutable: boolean} | undefined> {
  const match = /^\/(app\.(?:js|css)|assets\/[A-Za-z0-9._-]+\.(?:woff2?))$/.exec(pathname);
  if (!match) return undefined;
  const name = match[1]!;
  const body = await readFile(new URL(name, DIST)).catch(() => undefined);
  if (!body) return undefined;
  // Fonts carry a hash in their names; app.js and app.css don't.
  return {body, type: TYPES[name.slice(name.lastIndexOf("."))]!, immutable: name.startsWith("assets/")};
}

async function handle(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", "http://ui");
  if (process.env.UI_DEBUG) console.log(request.method, url.pathname);
  const json = (status: number, value: unknown) =>
    response
      .writeHead(status, {"Content-Type": "application/json", "Cache-Control": "no-store"})
      .end(JSON.stringify(value ?? null));

  // Unauthenticated, for the load balancer's health check.
  if (url.pathname === "/healthz") return response.writeHead(200).end("ok");

  // Sign-in, with Google. What the sign-in page offers.
  if (url.pathname === "/api/auth")
    return json(200, {google: Boolean(googleApp()), passcode: Boolean(process.env.UI_PASSCODE), domain: DOMAIN});
  if (url.pathname === "/auth/google") return googleStart(request, response);
  if (url.pathname === "/auth/google/callback") {
    try {
      return await googleCallback(url, request, response);
    } catch (error) {
      console.error(error);
      return response.writeHead(303, {Location: "/?denied=1"}).end();
    }
  }
  // For trying it locally without Google: a passcode signs in as UI_DEV_EMAIL.
  if (url.pathname === "/login" && process.env.UI_PASSCODE) {
    const code =
      request.method === "POST" ? new URLSearchParams(await readText(request)).get("code") : url.searchParams.get("code");
    const email = process.env.UI_DEV_EMAIL ?? `dev@${DOMAIN}`;
    if (code !== process.env.UI_PASSCODE || !allowed(email)) return response.writeHead(303, {Location: "/?denied=1"}).end();
    const local = email.split("@")[0]!;
    return signIn(request, response, email, local.charAt(0).toUpperCase() + local.slice(1));
  }
  // An invite link: /invite?code=... signs a colleague in as their guest.
  if (url.pathname === "/invite") {
    const code = url.searchParams.get("code") ?? "";
    if (!invites().has(inviteId(code))) return response.writeHead(303, {Location: "/?denied=1"}).end();
    const g = guest(code);
    return signIn(request, response, g.email, g.name, g.id);
  }
  if (url.pathname === "/logout")
    return response
      .writeHead(303, {Location: "/", "Set-Cookie": `${SESSION}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure(request)}`})
      .end();

  const file = request.method === "GET" ? await asset(url.pathname) : undefined;
  if (file)
    return response
      .writeHead(200, {
        "Content-Type": file.type,
        "Cache-Control": file.immutable ? "public, max-age=31536000, immutable" : "no-cache",
      })
      .end(file.body);
  if (url.pathname === "/" && request.method === "GET")
    return response
      .writeHead(200, {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"})
      .end(page);

  const session = sessionOf(request);
  if (url.pathname === "/oauth/mcp/start" || url.pathname === "/oauth/mcp/callback") {
    if (!session) return response.writeHead(303, {Location: "/"}).end();
    try {
      const to = url.pathname === "/oauth/mcp/start" ? await mcpOauthStart(url, session) : await mcpOauthCallback(url, session);
      return response.writeHead(303, {Location: to}).end();
    } catch (error) {
      console.error(error);
      return response.writeHead(303, {Location: "/?oauth=failed"}).end();
    }
  }
  if (url.pathname === "/oauth/start" || url.pathname === "/oauth/callback") {
    if (!session) return response.writeHead(303, {Location: "/"}).end();
    try {
      const to = url.pathname === "/oauth/start" ? oauthStart(url, session) : await oauthCallback(url, session);
      return response.writeHead(303, {Location: to}).end();
    } catch (error) {
      console.error(error);
      return response.writeHead(303, {Location: "/?oauth=failed"}).end();
    }
  }

  const route = routes[`${request.method} ${url.pathname}`];
  if (!route) return json(404, {error: "Not found"});
  if (!session) return json(401, {error: "Sign in"});
  try {
    const account = accountOf(session.email);
    await account.ensure(session.name);
    const body = request.method === "POST" ? parseBody(await readText(request)) : {};
    return json(200, await route({body, url, account, session}));
  } catch (error) {
    if (error instanceof BadRequest) return json(400, {error: error.message});
    // Restate's status for a handler's terminal error, such as an unknown approval code.
    if (error instanceof HttpCallError && error.status >= 400 && error.status < 500)
      return json(error.status, {error: error.responseText});
    console.error(error);
    return json(502, {error: "Restate is unreachable"});
  }
}

async function readText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new BadRequest("Too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseBody(raw: string): Body {
  try {
    const body: unknown = JSON.parse(raw || "{}");
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Body;
  } catch {}
  throw new BadRequest("Expected a JSON object");
}

const port = Number(process.env.PORT ?? 3000);
const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    console.error(error);
    if (!response.headersSent) response.writeHead(error instanceof BadRequest ? 400 : 500);
    response.end();
  });
});
// The page's socket, signed in with the same cookie, and only from this site's
// own pages: a browser sends the cookie along to a socket another site opens.
server.on("upgrade", (request, socket, head) => {
  const session = sessionOf(request);
  const sameSite = !request.headers.origin || URL.parse(request.headers.origin)?.host === request.headers.host;
  if (new URL(request.url ?? "/", "http://ui").pathname !== "/ws" || !session || !sameSite) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, session));
});
server.listen(port, () => console.log(`UI on :${port}`));
