// Sends to the generic webhook, as any tool would: makes a key pair, or signs
// and posts one delivery.
//
//   pnpm --filter @personas/client hook keygen sender.pem
//     writes the private key to sender.pem; prints the public key, for Settings
//   pnpm --filter @personas/client hook send <url> sender.pem <scope> <key> <source> <to|-> "text"
//     e.g. … send http://localhost:8080/Webhooks/hook sender.pem u3f… k1a2… sentry triage "Error rate up 4x"
import {randomUUID} from "node:crypto";
import {readFileSync, writeFileSync} from "node:fs";
import {newHookKeyPair, signHook} from "../src/hook.js";

const [command, ...args] = process.argv.slice(2);
if (command === "keygen" && args[0]) {
  const {privateKey, publicKey} = newHookKeyPair();
  writeFileSync(args[0], privateKey, {mode: 0o600});
  console.log(publicKey);
} else if (command === "send" && args.length === 7) {
  const [url, keyFile, scope, key, source, to, text] = args as [string, string, string, string, string, string, string];
  const {body, headers} = signHook(readFileSync(keyFile, "utf8"), {
    scope,
    key,
    id: randomUUID(),
    source,
    ...(to === "-" ? {} : {to}),
    text,
  });
  const response = await fetch(url, {method: "POST", headers, body});
  console.log(response.status, await response.text());
  if (!response.ok) process.exitCode = 1;
} else {
  console.error("usage: hook keygen <private-key-file> | hook send <url> <private-key-file> <scope> <key> <source> <to|-> <text>");
  process.exitCode = 2;
}
