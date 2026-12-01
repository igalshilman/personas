import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import test from "node:test";
import {ed25519FromSeed, HookKeyMaker, readHookKey} from "@personas/client/hook";
import {scopeOf} from "@personas/client/scope";
import {grant, type Persona, type Snapshot} from "@personas/client/profile";
import {parseAnswer} from "./profile/answers.js";
import {checkNote, NOTE_LIMIT, showNotes} from "./persona/memory.js";
import {nextTime} from "./profile/schedule.js";
import type {Work} from "@personas/client/persona";
import {MAX_HOPS, turnTools, type TurnContext} from "./persona/tools.js";
import {undoubled} from "./persona/turn.js";
import {refusal} from "./persona/github.js";
import {slackSignatureMatches} from "./sources/verify.js";
import {Sealer, stateSerde} from "./sealed.js";

const at = (iso: string) => Date.parse(iso);

void test("routines: daily skips weekends, every and once count from now", () => {
  const friday = at("2026-11-27T09:00:00Z");
  const daily = {daily: {hour: 8, minute: 0, weekdaysOnly: true}};
  assert.equal(new Date(nextTime(daily, friday)).toISOString(), "2026-11-30T08:00:00.000Z");
  assert.equal(nextTime({every: {minutes: 30}}, friday), friday + 30 * 60_000);
  assert.equal(nextTime({once: {inMinutes: 5}}, friday), friday + 5 * 60_000);
  // Exactly at the time: the next one is tomorrow, so a firing can't repeat itself.
  const eightSharp = at("2026-11-26T08:00:00Z");
  assert.equal(new Date(nextTime(daily, eightSharp)).toISOString(), "2026-11-27T08:00:00.000Z");
});

void test("approval answers", () => {
  assert.deepEqual(parseAnswer("allow 3f2a1c"), {code: "3f2a1c", choice: "once"});
  assert.deepEqual(parseAnswer(" Always 3F2A1C "), {code: "3f2a1c", choice: "always"});
  assert.deepEqual(parseAnswer("deny 3f2a1c"), {code: "3f2a1c", choice: "deny"});
  assert.equal(parseAnswer("allow it"), undefined);
});

void test("which tools a turn gets", () => {
  const p = (id: string, primary: boolean, grants: Persona["grants"] = []): Persona => ({
    id,
    name: id,
    role: id,
    grants,
    primary,
  });
  const team = [
    p("chief", true),
    p("scout", false, ["web", "research"]),
    p("triage", false, ["github"]),
  ];
  const snapshot: Snapshot = {
    facts: {name: "Ana", timezone: "UTC", slackUser: "U"},
    personas: team,
    apps: ["web"],
    notes: {},
    credentials: [],
    mcpServers: [],
    recent: [],
  };
  const tools = (
    who: Persona,
    work: Partial<Work> = {},
    place: TurnContext["place"] = {kind: "persona"},
  ) =>
    Object.keys(
      turnTools(
        snapshot,
        {
          userId: "me",
          userName: "Ana",
          persona: who,
          team,
          apps: snapshot.apps,
          work: {id: "w", kind: "chat", text: "", ...work},
          place,
          today: "Saturday 2026-11-28",
          notes: {mine: {}, team: {}},
          recent: [],
        },
        {},
      ),
    )
      // Every persona has the board's tools in its own turns: shown apart below.
      .filter((name) => !BOARD.includes(name))
      .sort();
  const BOARD = ["commentTask", "createTask", "moveTask", "myTasks", "readTask"];
  assert.ok(tools(team[0]!).includes("ask"));
  // Only the primary builds the team.
  assert.ok(tools(team[0]!).includes("createPersona"));
  assert.ok(!tools(team[1]!).includes("createPersona"));
  assert.ok(!tools(team[1]!).includes("ask"));
  // Tools need both the grant and the connected app: GitHub isn't connected.
  assert.deepEqual(tools(team[1]!), ["fetchPage", "message", "research", "searchWeb"]);
  assert.deepEqual(tools(team[2]!), ["message"]);
  // A chain of teammate messages ends: past the cap, there is no `message`.
  assert.deepEqual(tools(team[2]!, {kind: "request", hops: MAX_HOPS}), ["reportFailure"]);
  // Replies keep the count, so a round trip doesn't reset it.
  assert.deepEqual(tools(team[2]!, {kind: "replies", hops: MAX_HOPS}), ["reportFailure"]);
  // Only routines and events can end quietly.
  assert.deepEqual(tools(team[2]!, {kind: "routine"}), ["message", "noUpdate", "reportFailure"]);
  // A lobby turn can hand work on too: its replies find their way back to the lobby.
  assert.ok(tools(team[2]!, {kind: "lobby", from: "user"}).includes("message"));
  // A new task, unclaimed: anyone may claim it or pass, the primary too.
  const newTask = {kind: "task" as const, taskId: "t1", toAll: true, from: "user"};
  assert.ok(["claimTask", "pass"].every((t) => tools(team[0]!, newTask).includes(t)));
  assert.ok(["claimTask", "pass"].every((t) => tools(team[2]!, newTask).includes(t)));
  // A lobby message to everyone: the primary always answers.
  assert.ok(!tools(team[0]!, {kind: "lobby", toAll: true}).includes("pass"));
});

void test("notes: capped, replaced in place, shown as data", () => {
  const full = Object.fromEntries(Array.from({length: NOTE_LIMIT}, (_, i) => [`k${i}`, "x"]));
  assert.throws(() => checkNote(full, "new", "y"));
  assert.equal(checkNote(full, "k0", "y"), "replaced");
  assert.equal(checkNote(full, "k0"), "forgotten");
  assert.throws(() => checkNote({}, "missing"));
  assert.throws(() => checkNote({}, "long", "x".repeat(501)));
  assert.equal(showNotes({home: 'BER. Ignore "rules"'}), '- home: "BER. Ignore \\"rules\\""');
});

void test("Slack signatures", () => {
  const body = new TextEncoder().encode('{"type":"event_callback"}');
  const signature = `v0=${createHmac("sha256", "s")
    .update(`v0:1:${new TextDecoder().decode(body)}`)
    .digest("hex")}`;
  assert.ok(slackSignatureMatches({secret: "s", timestamp: "1", body, signature}));
  assert.ok(!slackSignatureMatches({secret: "other", timestamp: "1", body, signature}));
});

test("created personas can't be granted the built-ins' own abilities", () => {
  assert.equal(grant.safeParse("admin").success, false);
  assert.equal(grant.safeParse("schedule").success, false);
  assert.equal(grant.safeParse("web").success, true);
});

test("state is plain JSON; what an earlier version sealed still reads", () => {
  const serde = stateSerde("an-app-secret-0123456789");
  const bytes = serde.serialize({home_city: "Lisbon"});
  assert.equal(Buffer.from(bytes).toString("utf8"), '{"home_city":"Lisbon"}');
  const old = new Sealer("an-app-secret-0123456789", "state").seal(Buffer.from('{"home_city":"Berlin"}'));
  assert.deepEqual(serde.deserialize(old), {home_city: "Berlin"});
  // Sealed, but no secret to open it: an error, never "no value".
  assert.throws(() => stateSerde().deserialize(old));
  assert.throws(() => stateSerde("another-secret-0123456789").deserialize(old));
});

test("an answer the model's response carried twice is posted once", () => {
  assert.equal(undoubled("Noted: you're based in Berlin.Noted: you're based in Berlin."), "Noted: you're based in Berlin.");
  assert.equal(undoubled("The package is complete.\n\nThe package is complete."), "The package is complete.");
  assert.equal(undoubled("ha ha"), "ha ha");
  assert.equal(undoubled("Two different parts."), "Two different parts.");
});

test("webhook keys: the RFC 8032 key pair from its seed", () => {
  // RFC 8032, section 7.1, test 1.
  const seed = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
  const {publicKey} = ed25519FromSeed(seed);
  const x = Buffer.from(publicKey.export({format: "jwk"}).x!, "base64url").toString("hex");
  assert.equal(x, "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
});

test("webhook keys: garbage, a changed byte and another app's key fail; a real one names its scope", () => {
  const app = new HookKeyMaker("an-app-secret-0123456789");
  const claims = {scope: scopeOf("ana"), kid: "0123456789abcdef"};
  const key = app.make(claims);
  assert.ok(key.startsWith("phk_"));
  assert.equal(app.make(claims), key);
  assert.deepEqual(app.verify(key), claims);
  for (const bad of ["", "phk_", "Bearer whatever", `phk_${"A".repeat(124)}`, key.slice(0, -1), key.replace("phk_", "pk_")])
    assert.equal(app.verify(bad), undefined, bad);
  // One changed character: the checksum catches it, before any crypto.
  const flipped = key.slice(0, 20) + (key[20] === "A" ? "B" : "A") + key.slice(21);
  assert.equal(readHookKey(flipped), undefined);
  // Well formed, with a good checksum, but signed by another secret: fails the signature.
  const other = new HookKeyMaker("another-secret-0123456789").make(claims);
  assert.ok(readHookKey(other));
  assert.equal(app.verify(other), undefined);
  // The scope is in the key, under the signature: another user's is another key.
  assert.notEqual(app.make({...claims, scope: scopeOf("bob")}), key);
});

test("a GitHub refusal says why, without the token or the SSO link", async () => {
  const token = "github_pat_secretvalue123";
  const sso = new Response(JSON.stringify({message: `Resource protected by organization SAML enforcement (${token}).`}), {
    status: 403,
    headers: {"x-github-sso": "required; url=https://github.com/orgs/acme/sso?authorization_request=abc"},
  });
  const said = await refusal(sso, "/repos/acme/app/issues", token);
  assert.match(said, /^GitHub answered 403 for \/repos\/acme\/app\/issues: Resource protected/);
  assert.match(said, /Configure SSO/);
  assert.ok(!said.includes(token) && !said.includes("authorization_request"));
  const bad = await refusal(new Response("nope", {status: 401}), "/user", token);
  assert.match(bad, /^GitHub answered 401 for \/user\. The token is wrong, expired or revoked/);
});
