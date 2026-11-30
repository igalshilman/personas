// Sends one delivery to the generic webhook, as any tool would. The key is the
// one copied from Settings → Webhook, in PERSONAS_HOOK_KEY.
//
//   PERSONAS_HOOK_KEY=phk_… pnpm --filter @personas/client hook <url> <to|-> <source> "text"
//   e.g. … hook http://localhost:8080/Webhooks/hook triage sentry "Error rate up 4x"
import {randomUUID} from "node:crypto";
import {HOOK_KEY_HEADER} from "../src/hook.js";

const [url, to, source, text] = process.argv.slice(2);
const key = process.env.PERSONAS_HOOK_KEY;
if (!url || !to || !source || !text || !key) {
  console.error("usage: PERSONAS_HOOK_KEY=phk_… hook <url> <to|-> <source> <text>");
  process.exit(2);
}
const response = await fetch(url, {
  method: "POST",
  headers: {"content-type": "application/json", [HOOK_KEY_HEADER]: key},
  body: JSON.stringify({...(to === "-" ? {} : {to}), source, id: randomUUID(), text}),
});
console.log(response.status, await response.text());
if (!response.ok) process.exitCode = 1;
