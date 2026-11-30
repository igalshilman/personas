import {createHmac, timingSafeEqual} from "node:crypto";
import * as restate from "@restatedev/restate-sdk-gen";
import {TerminalError} from "@restatedev/restate-sdk";

/**
 * Checks Slack's `x-slack-signature`: `v0=` and the hex HMAC-SHA256 of
 * `v0:<timestamp>:<body>`, keyed with the app's signing secret.
 * https://api.slack.com/authentication/verifying-requests-from-slack
 */
export function slackSignatureMatches(request: {
  secret: string;
  timestamp: string;
  body: Uint8Array;
  signature: string;
}): boolean {
  const hmac = createHmac("sha256", request.secret);
  hmac.update(`v0:${request.timestamp}:`);
  hmac.update(request.body);
  return sameText(`v0=${hmac.digest("hex")}`, request.signature);
}

/**
 * Checks GitHub's `x-hub-signature-256`: `sha256=` and the hex HMAC-SHA256 of
 * the body, keyed with the webhook's secret.
 * https://docs.github.com/webhooks/using-webhooks/validating-webhook-deliveries
 */
export function githubSignatureMatches(request: {
  secret: string;
  body: Uint8Array;
  signature: string;
}): boolean {
  const hmac = createHmac("sha256", request.secret).update(request.body);
  return sameText(`sha256=${hmac.digest("hex")}`, request.signature);
}

/** Compares in constant time, so the response time doesn't reveal the signature. */
function sameText(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The request's header, lowercase as Restate passes them. */
export function header(name: string): string {
  return restate.handlerRequest().headers.get(name) ?? "";
}

/** A failed check: Restate doesn't retry it, and a sync sender gets 401. */
export function unauthorized(reason: string): TerminalError {
  return new TerminalError(reason, {errorCode: 401});
}

/** A secret from the environment. Missing, it's a plain error: Restate retries until it's set. */
export function secret(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
