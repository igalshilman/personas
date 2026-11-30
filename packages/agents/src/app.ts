import {connect, serve} from "@restatedev/restate-sdk";
import {board} from "./board.js";
import {lobby} from "./lobby.js";
import {outbox} from "./outbox.js";
import {persona} from "./persona/persona.js";
import {profile} from "./profile/profile.js";
import {requests} from "./requests.js";
import {researcherService} from "./researcher.js";
import {credentials} from "./sealed.js";
import {isolation} from "./scope.js";
import {webhooks} from "./sources/webhooks.js";
import {thread} from "./thread/thread.js";
import {world} from "./world/world.js";

const services = [
  // A user's account, one object per persona, and one per Slack thread.
  profile,
  persona,
  thread,
  // Workers a persona fans out to, and the waiting for teammates' replies.
  researcherService,
  requests,
  // The room where the user and every persona talk in the open, and the task board.
  lobby,
  board,
  // The connected apps (sample data), where updates go, and where events come from.
  world,
  outbox,
  webhooks,
];

/** Every handler checks that it was called in its user's scope. */
const defaultServiceOptions = {hooks: [isolation]};

if (process.env.RESTATE_CONNECT_KEY && !credentials)
  // A shared deployment takes credentials, and keeps them sealed.
  throw new Error("APP_SECRET must be set when connecting to Restate Cloud");
if (!credentials) console.warn("APP_SECRET is not set: the app can't take credentials.");

if (process.env.RESTATE_CONNECT_KEY) {
  // Restate Cloud: the app dials out with the connect key, so it needs no
  // public endpoint. Register it once as connect://<RESTATE_CONNECT_NAME>.
  connect({services, name: process.env.RESTATE_CONNECT_NAME ?? "personas", defaultServiceOptions});
} else {
  await serve({services, port: Number(process.env.PORT ?? 9080), defaultServiceOptions});
}
