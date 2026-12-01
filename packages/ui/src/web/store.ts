// The page's state: each view kept in memory, one WebSocket to the server.
// The page tells the server which view it shows and how many of its messages
// it has; the server pushes only what's new. Sending, approving and loading
// older messages are plain requests.
import type {LobbyMessage} from "@personas/client/lobby";
import type {Task, TaskComment, TaskStatus} from "@personas/client/board";

export type ToolResult = {status?: string; message?: string} | unknown;
export type Message =
  | {role: "user"; content: string}
  | {
      role: "assistant";
      content: string;
      calls?: {id: string; name: string; input: unknown}[];
    }
  | {role: "tool"; callId: string; name: string; result: ToolResult};

export type PersonaInfo = {id: string; name: string; primary: boolean; busy: boolean};
export type Approval = {
  code: string;
  personaId: string;
  tool: string;
  input: unknown;
  expiresAt: number;
};
export type FeedEntry = {id: string; at: number; personaId?: string; kind: string; text: string};
export type Pending = {id: string; text: string; at: number};
export type {LobbyMessage, Task, TaskComment, TaskStatus};
export type Field = {key: string; label: string; secret: boolean};
/** A credential dialog: one a persona waits for (with its code), or one opened from the page. */
export type CredentialDialog = {
  connector: string;
  name: string;
  fields: Field[];
  help: string;
  /** An MCP server that signs in with OAuth. */
  oauth?: boolean;
  code?: string;
  personaId?: string;
  reason?: string;
};
export type Settings = {
  facts: {name: string};
  personas: {id: string; name: string; role: string; grants: string[]; primary: boolean}[];
  connectors: {
    kind: string;
    name: string;
    does: string;
    connected: boolean;
    usedBy: string[];
    credential?: {via: "token" | "oauth"; hint: string; savedAt: number; kind?: string; same?: boolean};
    fields?: Field[];
    help?: string;
  }[];
  sinks: {id: string; kind: string; target: string; routes: string[]}[];
  triggers: {id: string; personaId: string; source: string; channel?: string; phrase?: string; instruction: string}[];
  rules: Record<string, "allow" | "ask">;
  notes: Record<string, string>;
  mcpServers: {
    id: string;
    name: string;
    url: string;
    auth: "none" | "oauth" | "token";
    readOnly: string[];
    usedBy: string[];
    credential?: {via: "token" | "oauth"; hint: string; savedAt: number; kind?: string; same?: boolean};
  }[];
  routines: {id: string; personaId: string; instruction: string; next: string; when: unknown}[];
  hooks: {keys: {id: string; name: string; to?: string; createdAt: number}[]; url?: string};
};
export type View = {start: number; messages?: Message[]; pending: Pending[]};

export type State = {
  connected: boolean;
  signedOut: boolean;
  /** Who's signed in. */
  me?: {email: string; name: string};
  /** How you can sign in, when you aren't. */
  auth?: {google: boolean; passcode: boolean; domain: string};
  revision: number;
  personas: PersonaInfo[];
  approvals: Approval[];
  tab: string;
  views: Record<string, View>;
  /** `loaded`: the server has sent it once, even if empty. */
  feed: {last: string; entries: FeedEntry[]; loaded: boolean};
  lobby: {start: number; messages?: LobbyMessage[]; pending: Pending[]};
  /** The task board, as of its revision; -1 until the server sends it. */
  board: {revision: number; tasks: Task[]};
  /** Each task opened, with its conversation, as of the board's revision. */
  tasks: Record<string, {revision: number; task: Task; comments: TaskComment[]}>;
  settings?: Settings;
  /** Credentials personas wait for: each opens the dialog. */
  credentialRequests: CredentialDialog[];
  /** Connectors the server can connect with OAuth. */
  oauth: string[];
  /** A dialog the user opened themselves, from their page. */
  dialog?: CredentialDialog;
  /** Something went wrong out of view: shown until things work again. */
  error?: string;
};

let state: State = {
  connected: false,
  signedOut: false,
  revision: -1,
  personas: [],
  approvals: [],
  // You land in the lobby, whatever you looked at last.
  tab: "lobby",
  views: {},
  feed: {last: "", entries: [], loaded: false},
  lobby: {start: 0, pending: []},
  board: {revision: -1, tasks: []},
  tasks: {},
  credentialRequests: [],
  oauth: [],
};

// ---- Subscriptions, for useSyncExternalStore ----
const listeners = new Set<() => void>();
export const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const snapshot = () => state;
function change(next: Partial<State>) {
  state = {...state, ...next};
  for (const listener of listeners) listener();
}
function changeView(id: string, update: (view: View) => View) {
  const view = state.views[id] ?? {start: 0, pending: []};
  change({views: {...state.views, [id]: update(view)}});
}

export const uid = () =>
  crypto.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36);

// ---- Requests ----
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body ? {"Content-Type": "application/json"} : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401) {
    signOut();
    throw new Error("Signed out");
  }
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(value?.error ?? `HTTP ${response.status}`);
  return value as T;
}

// ---- The socket ----
let socket: WebSocket | undefined;
let retry = 0;

function have(tab: string): number | string {
  if (tab === "feed") return state.feed.last;
  if (tab === "board") return state.board.revision;
  if (tab.startsWith("task:")) return state.tasks[tab.slice(5)]?.revision ?? -1;
  if (tab === "lobby") return state.lobby.messages ? state.lobby.start + state.lobby.messages.length : -1;
  const view = state.views[tab];
  return view?.messages ? view.start + view.messages.length : -1;
}

/** Tells the server what this page shows and has; it sends the rest. */
function tell() {
  if (socket?.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify({type: "view", view: state.tab, have: have(state.tab)}));
}

export function connect() {
  if (document.hidden || socket || state.signedOut) return;
  const s = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  socket = s;
  s.onopen = () => {
    retry = 0;
    change({connected: true});
    tell();
  };
  s.onmessage = (event) => apply(JSON.parse(String(event.data)));
  s.onclose = async () => {
    if (socket === s) socket = undefined;
    change({connected: false});
    if (document.hidden) return;
    // Signed out, or the server restarted: check which, then reconnect.
    if (retry++ > 0) {
      const response = await fetch("/api/session").catch(() => undefined);
      if (response?.status === 401) return signOut();
    }
    setTimeout(connect, Math.min(10_000, 500 * 2 ** retry));
  };
}

/** Signs in first if the cookie is missing or stale, then connects. */
export async function start() {
  const response = await fetch("/api/session").catch(() => undefined);
  if (response?.status === 401) return signOut();
  if (response?.ok) change({me: await response.json()});
  // Back from an OAuth sign-in that didn't finish.
  if (new URLSearchParams(location.search).has("oauth")) change({error: "The sign-in didn't finish. Try again."});
  if (location.search) history.replaceState(null, "", "/");
  connect();
}

export function disconnect() {
  socket?.close();
}

function signOut() {
  socket?.close();
  change({signedOut: true, connected: false});
  fetch("/api/auth")
    .then((r) => r.json())
    .then((auth) => change({auth}))
    .catch(() => {});
}

type ServerMessage =
  | {
      type: "team";
      revision: number;
      personas: PersonaInfo[];
      approvals: Approval[];
      credentialRequests: CredentialDialog[];
      oauth: string[];
    }
  | {type: "feed"; last: string; entries: FeedEntry[]}
  | {type: "conversation"; id: string; start: number; messages: Message[]}
  | {type: "lobby"; start: number; messages: LobbyMessage[]}
  | {type: "board"; revision: number; tasks: Task[]}
  | {type: "task"; revision: number; task: Task; comments: TaskComment[]}
  | {type: "settings"; settings: Settings}
  | {type: "error"; message: string};

/** Whether the error shown is the server's: it goes away once the server answers again. */
let serverError = false;

function apply(message: ServerMessage) {
  if (serverError && message.type !== "error") {
    serverError = false;
    change({error: undefined});
  }
  if (message.type === "team") {
    change({
      revision: message.revision,
      personas: message.personas,
      approvals: message.approvals,
      credentialRequests: message.credentialRequests ?? [],
      oauth: message.oauth ?? [],
    });
    const {tab, personas} = state;
    if (!tab || (!VIEWS.has(tab) && !tab.startsWith("task:") && !personas.some((p) => p.id === tab))) select("lobby");
  } else if (message.type === "feed") {
    change({feed: {last: message.last, entries: message.entries, loaded: true}});
  } else if (message.type === "conversation") {
    changeView(message.id, (view) => {
      const end = view.messages ? view.start + view.messages.length : -1;
      // The first page, or a gap: take it whole. Otherwise it continues what's here.
      const fresh = !view.messages || message.start !== end;
      const messages = fresh ? message.messages : [...view.messages!, ...message.messages];
      const start = fresh ? message.start : view.start;
      // A sent message shows as pending until the persona has it.
      const texts = new Set(messages.map(userText).filter(Boolean));
      const pending = view.pending.filter((p) => !texts.has(p.text) && Date.now() - p.at < 120_000);
      return {start, messages, pending};
    });
  } else if (message.type === "lobby") {
    const room = state.lobby;
    const end = room.messages ? room.start + room.messages.length : -1;
    const fresh = !room.messages || message.start !== end;
    const messages = fresh ? message.messages : [...room.messages!, ...message.messages];
    const mine = new Set(messages.filter((m) => m.from === "user").map((m) => m.text));
    change({
      lobby: {
        start: fresh ? message.start : room.start,
        messages,
        pending: room.pending.filter((p) => !mine.has(p.text) && Date.now() - p.at < 120_000),
      },
    });
  } else if (message.type === "board") {
    change({board: {revision: message.revision, tasks: message.tasks}});
  } else if (message.type === "task") {
    const {revision, task, comments} = message;
    change({tasks: {...state.tasks, [task.id]: {revision, task, comments}}});
  } else if (message.type === "settings") {
    change({settings: message.settings});
  } else if (message.type === "error") {
    serverError = true;
    change({error: message.message});
  }
}

/** The views that aren't a persona. */
export const VIEWS = new Set(["lobby", "board", "approvals", "feed", "you"]);

// ---- Actions ----
export function select(tab: string) {
  if (tab === state.tab) return;
  change({tab});
  tell();
}

export async function send(personaId: string, text: string) {
  const pending: Pending = {id: uid(), text, at: Date.now()};
  changeView(personaId, (view) => ({...view, pending: [...view.pending, pending]}));
  try {
    await api("POST", "/api/chat", {persona: personaId, text, id: pending.id});
  } catch (error) {
    changeView(personaId, (view) => ({...view, pending: view.pending.filter((p) => p !== pending)}));
    throw error;
  }
}

export async function postLobby(text: string) {
  const pending: Pending = {id: uid(), text, at: Date.now()};
  change({lobby: {...state.lobby, pending: [...state.lobby.pending, pending]}});
  try {
    await api("POST", "/api/lobby", {text, id: pending.id});
  } catch (error) {
    change({lobby: {...state.lobby, pending: state.lobby.pending.filter((p) => p !== pending)}});
    throw error;
  }
}

export const createTask = (title: string, description: string) =>
  api<string>("POST", "/api/task", {title, description});
export const commentTask = (id: string, text: string) => api("POST", "/api/task/comment", {id, text});
export const moveTask = (id: string, status: TaskStatus) => api("POST", "/api/task/move", {id, status});
export const assignTask = (id: string, to: string) => api("POST", "/api/task/assign", {id, to});

export const dismissError = () => change({error: undefined});
export const openDialog = (dialog: CredentialDialog) => change({dialog});
export const closeDialog = () => change({dialog: undefined});
/** Sent to this app's server only; it wraps it before anything stores it. */
export async function saveCredential(connector: string, values: Record<string, string>) {
  await api("POST", "/api/credential", {connector, values});
  change({dialog: undefined});
}
export const removeMcp = (id: string) => api("POST", "/api/mcp/remove", {id});
export const forgetMcp = (id: string) => api("POST", "/api/mcp/forget", {id});
export const cancelCredential = (code: string) => api("POST", "/api/credential/cancel", {code});
export const forgetCredential = (connector: string) => api("POST", "/api/credential/forget", {connector});

export const setConnector = (kind: string, connected: boolean) =>
  api("POST", "/api/connector", {kind, connected});
export const cancelSchedule = (id: string) => api("POST", "/api/schedule/cancel", {id});
export const setRule = (tool: string, rule: "allow" | "ask") => api("POST", "/api/rule", {tool, rule});
export const forgetNote = (key: string) => api("POST", "/api/note/forget", {key});
/** A webhook key's secret: from the app to this page, to copy into a tool. */
export const hookSecret = async (id: string) => (await api<{secret: string}>("POST", "/api/hook-key/secret", {id})).secret;
export const removeHookKey = (id: string) => api("POST", "/api/hook-key/remove", {id});

export const stop = (personaId: string) => api("POST", "/api/interrupt", {persona: personaId});

export const decide = (code: string, choice: "once" | "always" | "deny") =>
  api<string>("POST", "/api/decide", {code, choice, id: uid()});

export async function loadOlder(personaId: string) {
  const view = state.views[personaId];
  if (!view?.messages || view.start === 0) return;
  const page = await api<{start: number; messages: Message[]}>(
    "GET",
    `/api/older?persona=${encodeURIComponent(personaId)}&before=${view.start}`,
  );
  changeView(personaId, (v) =>
    v.messages && page.start + page.messages.length === v.start
      ? {...v, start: page.start, messages: [...page.messages, ...v.messages]}
      : v,
  );
}

/** The text of a message the user sent: a chat, or a chat a running turn took as steering. */
export function userText(message: Message): string | undefined {
  if (message.role !== "user") return undefined;
  const chat = /^\[chat\]\s*/.exec(message.content);
  if (chat) return message.content.slice(chat[0].length);
  try {
    const note = JSON.parse(message.content);
    if (note?.type === "steering") return String(note.message);
  } catch {}
  return undefined;
}

// Disconnect while the page is in the background, so nothing is polled for
// it; catch up when it's back.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) disconnect();
  else connect();
});
