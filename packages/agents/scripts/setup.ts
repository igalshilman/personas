// Loads the sample apps and Ana's profile into a running app.
//   node --import tsx scripts/setup.ts [ingress] [--team]
// By default Ana starts with Chief alone, and builds her team by asking Chief.
// --team starts with the scenario's team: Chief, Scout and Triage.
// OWNER_SLACK_ID: Ana's Slack user ID, for approval cards and answers.
// PHONE_WEBHOOK_URL: optional, receives finished work.
// RESTATE_AUTH_TOKEN: an API key, for a Restate Cloud ingress.
import {sampleWorld} from "../src/world/fixtures.js";
import {scopeOf} from "@personas/client/scope";
import {sampleProfile, starterProfile} from "./sample-profile.js";

const args = process.argv.slice(2);
const ingress = args.find((a) => !a.startsWith("--")) ?? "http://localhost:8080";
const profile = (args.includes("--team") ? sampleProfile : starterProfile)({
  owner: process.env.OWNER_SLACK_ID ?? "U_ANA",
  phone: process.env.PHONE_WEBHOOK_URL,
});
for (const [path, body] of [
  ["World/me/seed", sampleWorld],
  ["Profile/me/setup", profile],
] as const) {
  // Ana's objects answer only in her scope.
  const response = await fetch(`${ingress}/restate/scope/${scopeOf("ana")}/call/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(process.env.RESTATE_AUTH_TOKEN
        ? {authorization: `Bearer ${process.env.RESTATE_AUTH_TOKEN}`}
        : {}),
    },
    body: JSON.stringify(body),
  });
  console.log(path, response.status, await response.text());
}
