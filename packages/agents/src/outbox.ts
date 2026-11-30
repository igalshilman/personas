// Calls out to where people are: a feed entry to one sink (a Slack DM or
// channel, or a webhook such as a phone), and the posts, edits and reactions
// of Slack threads. Callers send here one way, or wait only for a post's
// timestamp, so a slow or failing sink never holds up the profile. Restate
// retries until the sink answers; statuses that can't get better stop the
// retries, and an outage longer than the retries pauses the invocation, to
// resume from the UI or CLI.
import * as restate from "@restatedev/restate-sdk-gen";
import {TerminalError} from "@restatedev/restate-sdk";
import type {FeedEntry, Sink} from "@personas/client/profile";

export const outboxContract = restate.iface.service("Outbox", {
  deliver: restate.iface.json<{sink: Sink; entry: FeedEntry}, void>(),
  post: restate.iface.json<{channel: string; threadTs?: string; text: string}, {ts: string}>(),
  update: restate.iface.json<{channel: string; ts: string; text: string}, void>(),
  react: restate.iface.json<{channel: string; ts: string; name: string}, void>(),
});

export const outbox = restate.implement(outboxContract, {
  handlers: {
    *deliver({sink, entry}) {
      const text = `${label(entry)} ${entry.text}`;
      yield* restate.run(
        () => {
          if (sink.kind === "webhook") return post(sink.target, {...entry, text}).then(() => "");
          return slack("chat.postMessage", {
            channel: entry.thread?.channel ?? sink.target,
            thread_ts: entry.thread?.ts,
            text,
            blocks: entry.kind === "decision" && entry.code ? card(text, entry.code) : undefined,
          }).then(() => "");
        },
        {name: `Deliver to ${sink.id}`},
      );
    },
    *post({channel, threadTs, text}) {
      const reply = yield* restate.run(
        () => slack("chat.postMessage", {channel, thread_ts: threadTs, text}),
        {name: "Post"},
      );
      return {ts: String(reply.ts ?? "")};
    },
    *update({channel, ts, text}) {
      yield* restate.run(() => slack("chat.update", {channel, ts, text}).then(() => ""), {
        name: "Update",
      });
    },
    *react({channel, ts, name}) {
      yield* restate.run(
        () => slack("reactions.add", {channel, timestamp: ts, name}).then(() => ""),
        {name: `React ${name}`},
      );
    },
  },
  options: {
    // Back off up to a minute between attempts: a sink can be down for a while.
    // After 12 attempts, pause instead of retrying forever.
    retryPolicy: {
      initialInterval: {milliseconds: 200},
      maxInterval: {seconds: 60},
      maxAttempts: 12,
      onMaxAttempts: "pause",
    },
  },
});

/** An approval as a Slack message with buttons. Each button's value is `<choice>:<code>`. */
function card(text: string, code: string) {
  const button = (label: string, choice: string, style?: "primary" | "danger") => ({
    type: "button",
    text: {type: "plain_text", text: label},
    action_id: `approval-${choice}`,
    value: `${choice}:${code}`,
    ...(style ? {style} : {}),
  });
  return [
    {type: "section", text: {type: "mrkdwn", text}},
    {
      type: "actions",
      elements: [
        button("Allow once", "once", "primary"),
        button("Always allow", "always"),
        button("Deny", "deny", "danger"),
      ],
    },
  ];
}

/** Slack answers 200 with `ok: false` for its own errors; a few of them pass. */
const SLACK_TRANSIENT = new Set([
  "ratelimited",
  "service_unavailable",
  "internal_error",
  "fatal_error",
  "request_timeout",
]);
type SlackReply = {ok?: boolean; error?: string; ts?: string};
async function slack(method: string, body: Record<string, unknown>): Promise<SlackReply> {
  const reply = (await post(`${slackApi()}/${method}`, body, slackToken())) as SlackReply;
  if (reply.ok !== false) return reply;
  if (SLACK_TRANSIENT.has(reply.error ?? "")) throw new Error(`Slack: ${reply.error}`);
  throw new TerminalError(`Slack refused: ${reply.error}`);
}

async function post(url: string, body: unknown, token?: string): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? {authorization: `Bearer ${token}`} : {}),
    },
    body: JSON.stringify(body),
  });
  // Rate limits and server errors pass; other client errors won't.
  if (response.status === 408 || response.status === 429 || response.status >= 500)
    throw new Error(`${url} answered ${response.status}`);
  if (!response.ok)
    throw new TerminalError(`${url} answered ${response.status}`, {errorCode: response.status});
  return (await response.json().catch(() => ({}))) as unknown;
}

const label = (entry: FeedEntry) => `[${entry.personaId ?? "profile"} · ${entry.kind}]`;
const slackApi = () => process.env.SLACK_API_URL ?? "https://slack.com/api";
const slackToken = () => process.env.SLACK_BOT_TOKEN ?? "";
