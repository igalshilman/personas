import assert from "node:assert/strict";
import {createHmac, createPublicKey, generateKeyPairSync} from "node:crypto";
import test from "node:test";
import {HOOK_SIGNATURE_HEADER, hookEnvelope, hookSignatureMatches, newHookKeyPair, publicKeyOf, signHook} from "@personas/client/hook";
import {grant, type Persona, type Snapshot} from "@personas/client/profile";
import {parseAnswer} from "./profile/answers.js";
import {checkNote, NOTE_LIMIT, showNotes} from "./persona/memory.js";
import {nextTime} from "./profile/schedule.js";
import type {Work} from "@personas/client/persona";
import {MAX_HOPS, turnTools, type TurnContext} from "./persona/tools.js";
import {undoubled} from "./persona/turn.js";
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

test("webhook signatures: the body exactly as sent, with the registered key only", () => {
  const sender = newHookKeyPair();
  const other = newHookKeyPair();
  const {body, headers} = signHook(sender.privateKey, {scope: `u${"0".repeat(32)}`, key: "k1", id: "d1", source: "sentry", text: "Error rate up"});
  const signature = headers[HOOK_SIGNATURE_HEADER]!;
  const bytes = Buffer.from(body);
  assert.ok(hookSignatureMatches(sender.publicKey, bytes, signature));
  assert.ok(!hookSignatureMatches(other.publicKey, bytes, signature));
  assert.ok(!hookSignatureMatches(sender.publicKey, Buffer.from(body.replace("sentry", "stripe")), signature));
  assert.ok(!hookSignatureMatches(sender.publicKey, bytes, "not-a-signature"));
  assert.ok(hookEnvelope.safeParse(JSON.parse(body)).success);
  // Re-serialized JSON isn't what was signed: whitespace alone breaks it.
  assert.ok(!hookSignatureMatches(sender.publicKey, Buffer.from(JSON.stringify(JSON.parse(body), null, 1)), signature));
});

test("a webhook key reads as PEM or base64, and only Ed25519", () => {
  const {publicKey} = newHookKeyPair();
  const pem = createPublicKey({key: {kty: "OKP", crv: "Ed25519", x: publicKey}, format: "jwk"}).export({format: "pem", type: "spki"}).toString();
  assert.equal(publicKeyOf(pem), publicKey);
  assert.equal(publicKeyOf(Buffer.from(publicKey, "base64url").toString("base64")), publicKey);
  const rsa = generateKeyPairSync("rsa", {modulusLength: 2048}).publicKey.export({format: "pem", type: "spki"}).toString();
  assert.throws(() => publicKeyOf(rsa));
  assert.throws(() => publicKeyOf("short"));
});
