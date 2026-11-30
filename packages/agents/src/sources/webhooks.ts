// Webhook sources, as Restate Cloud incoming-webhook targets. Each checks the
// sender's signature and hands the delivery on one way, keyed by the delivery
// ID, so a redelivery is dropped. A Slack message that mentions the app, a
// direct message, or a reply in a thread goes to that thread's object; other
// events go to the user's Profile, which decides which personas they wake.
//
// `hook` is the generic one, for any tool with an API key Support made: the
// key itself says, and proves, whose scope a delivery goes to.
import * as restate from "@restatedev/restate-sdk-gen";
import {SendOpts, TerminalError} from "@restatedev/restate-sdk";
import {boardContract} from "@personas/client/board";
import {HOOK_KEY_HEADER, HOOK_PREFIX, hookMessage} from "@personas/client/hook";
import {lobbyContract} from "@personas/client/lobby";
import {personaContract} from "@personas/client/persona";
import {personaKey, profileContract, type AppEvent} from "@personas/client/profile";
import {threadContract, threadKey} from "@personas/client/thread";
import {
  githubSignatureMatches,
  header,
  secret,
  slackSignatureMatches,
  unauthorized,
} from "./verify.js";
import {ME, scopeOf} from "../scope.js";
import {hookKeys} from "../sealed.js";

/** Whose profile a workspace's events belong to. One user per deployment in this demo. */
const userOf = () => process.env.DEMO_USER ?? "ana";
/** The app's own Slack user: a message that mentions it starts a thread conversation. */
const botUser = () => process.env.SLACK_BOT_USER ?? "U_PERSONAS";
const MAX_AGE_SECONDS = 5 * 60;

type SlackPayload =
  | {type: "url_verification"; challenge: string}
  | {
      type: "event_callback";
      event_id: string;
      event: {
        type: string;
        channel: string;
        user?: string;
        text?: string;
        ts?: string;
        thread_ts?: string;
        bot_id?: string;
        subtype?: string;
      };
    };

/** A button press on a message, from Slack's interactivity request. */
type SlackAction = {
  type: string;
  trigger_id: string;
  user: {id: string};
  actions?: {action_id: string; value?: string}[];
};

export const webhooks = restate.service({
  name: "Webhooks",
  handlers: {
    // Raw bytes in: the signatures cover the body exactly as sent.
    slack: restate.serdes(
      {input: restate.serde.binary, output: restate.serde.json},
      function* (body) {
        yield* verifySlack(body);
        const payload = parse(body) as SlackPayload;
        if (payload.type === "url_verification") return {challenge: payload.challenge};
        if (payload.type !== "event_callback" || !payload.event) return {ignored: true};
        const m = payload.event;
        // Our own posts come back as events: ignore bots, or we'd talk to ourselves.
        if (m.type !== "message" || m.bot_id || m.subtype || !m.text || !m.user || !m.ts)
          return {ignored: true};
        const mention = m.text.includes(`<@${botUser()}>`);
        const direct = m.channel.startsWith("D");
        if (m.thread_ts || mention || direct) {
          // One conversation per thread; a top-level message starts its own.
          const key = threadKey(m.channel, m.thread_ts ?? m.ts);
          restate
            .scope(scopeOf(userOf()))
            .sendClient(threadContract, key)
            .message(
              {ts: m.ts, user: m.user, text: m.text, mention: mention || direct},
              SendOpts.from({idempotencyKey: `slack-${payload.event_id}`}),
            );
          return {accepted: payload.event_id};
        }
        return publish({
          id: `slack-${payload.event_id}`,
          source: "slack",
          actor: m.user,
          channel: m.channel,
          text: m.text,
        });
      },
    ),
    // Slack's interactivity URL: button presses on approval cards. The body is
    // form-encoded, with the JSON in its `payload` field.
    slackActions: restate.serdes(
      {input: restate.serde.binary, output: restate.serde.json},
      function* (body) {
        yield* verifySlack(body);
        const form = new URLSearchParams(new TextDecoder().decode(body));
        const action = parseJson(form.get("payload") ?? "") as SlackAction;
        if (action.type !== "block_actions" || !action.actions) return {ignored: true};
        for (const [i, a] of action.actions.entries()) {
          const [choice, code] = (a.value ?? "").split(":");
          if (!a.action_id.startsWith("approval-") || !code) continue;
          restate
            .scope(scopeOf(userOf()))
            .sendClient(profileContract, ME)
            .decide(
              {code, choice: choice as "once" | "always" | "deny", by: action.user.id},
              SendOpts.from({idempotencyKey: `slack-action-${action.trigger_id}-${i}`}),
            );
        }
        return {};
      },
    ),
    github: restate.serdes(
      {input: restate.serde.binary, output: restate.serde.json},
      function* (body) {
        const signature = header("x-hub-signature-256");
        if (!githubSignatureMatches({secret: secret("GITHUB_WEBHOOK_SECRET"), body, signature}))
          throw unauthorized("bad signature");
        if (header("x-github-event") !== "issues") return {ignored: true};
        const payload = parse(body) as {
          action: string;
          issue: {
            number: number;
            title: string;
            body?: string;
            user: {login: string; type: string};
          };
          repository: {full_name: string};
        };
        if (payload.action !== "opened" || !payload.issue || payload.issue.user.type === "Bot")
          return {ignored: true};
        const {number, title, body: text = ""} = payload.issue;
        return publish({
          id: `github-${header("x-github-delivery")}`,
          source: "github",
          actor: payload.issue.user.login,
          channel: payload.repository.full_name,
          text: `New issue #${number}: ${title}\n${text}`.trim(),
        });
      },
    ),
    // Any tool with an API key: to a persona, the lobby or the board. The key
    // is checked before anything else, and says whose scope this goes to.
    // Never through the Profile's `ingest`, where a text like "allow <code>"
    // answers an approval: a tool can't approve anything.
    hook: restate.serdes(
      {input: restate.serde.binary, output: restate.serde.json},
      function* (body) {
        if (!hookKeys) throw new Error("APP_SECRET is not set");
        // Garbage, a key the app didn't make, and a revoked key: all the same 401.
        const claims = hookKeys.verify(header(HOOK_KEY_HEADER));
        if (!claims) throw unauthorized("bad key");
        const parsed = hookMessage.safeParse(parse(body));
        if (!parsed.success) throw new TerminalError(`Not a delivery: ${parsed.error.issues[0]?.message}`, {errorCode: 400});
        const m = parsed.data;
        const scoped = restate.scope(claims.scope);
        const profile = scoped.client(profileContract, ME);
        const key = yield* profile.hookKey({id: claims.kid});
        if (!key) throw unauthorized("bad key");
        if (key.to && m.to && m.to !== key.to)
          throw new TerminalError(`This key sends only to ${key.to}.`, {errorCode: 403});

        const to = key.to ?? m.to ?? "chief";
        const from = `${HOOK_PREFIX}${m.source}`;
        // With the sender's ID, a redelivery is dropped; without one, each call counts.
        const delivery = `${claims.kid}-${m.id ?? restate.handlerRequest().id}`;
        const once = (what: string) => ({idempotencyKey: `hook-${delivery}-${what}`});
        if (to === "lobby") {
          // A line in the room, as the user's: it wakes whom it @mentions, or everyone.
          scoped.sendClient(lobbyContract, ME).post({from, text: m.text, hops: 0}, SendOpts.from(once("lobby")));
        } else if (to === "board") {
          const [first = "", ...rest] = m.text.split("\n");
          const title = m.title ?? first.slice(0, 120);
          const description = m.title ? m.text : rest.join("\n").trim();
          scoped.sendClient(boardContract, ME).create({title, description, reporter: from}, SendOpts.from(once("board")));
        } else {
          const {personas} = yield* profile.snapshot();
          if (!personas.some((p) => p.id === to)) throw new TerminalError(`No persona ${to}.`, {errorCode: 404});
          scoped
            .sendClient(personaContract, personaKey(to))
            .deliver({id: `hook-${delivery}`, kind: "event", from, text: m.text}, SendOpts.from(once("persona")));
          scoped
            .sendClient(profileContract, ME)
            .publish({personaId: to, kind: "event", text: `${m.source}: ${m.text}`}, SendOpts.from(once("feed")));
        }
        return {accepted: m.id ?? true, to};
      },
    ),
  },
  options: {
    handlers: {
      slack: {accept: "*/*"},
      slackActions: {accept: "*/*"},
      github: {accept: "*/*"},
      hook: {accept: "*/*"},
    },
  },
});

/** Slack signs every request: the timestamp, and the body exactly as sent. */
function* verifySlack(body: Uint8Array): restate.Operation<void> {
  const timestamp = header("x-slack-request-timestamp");
  const now = (yield* restate.date().now()) / 1000;
  if (!(Math.abs(now - Number(timestamp)) <= MAX_AGE_SECONDS)) throw unauthorized("stale");
  const signature = header("x-slack-signature");
  if (!slackSignatureMatches({secret: secret("SLACK_SIGNING_SECRET"), timestamp, body, signature}))
    throw unauthorized("bad signature");
}

/** A signed body that isn't JSON won't become JSON on a retry. */
function parse(body: Uint8Array): unknown {
  return parseJson(new TextDecoder().decode(body));
}
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new TerminalError("Body is not JSON", {errorCode: 400});
  }
}

/** One way, so the webhook answers within Slack's three seconds. */
function publish(event: AppEvent) {
  restate
    .scope(scopeOf(userOf()))
    .sendClient(profileContract, ME)
    .ingest(event, SendOpts.from({idempotencyKey: event.id}));
  return {accepted: event.id};
}
