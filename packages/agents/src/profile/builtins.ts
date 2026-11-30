// The personas every user has next to their primary one. They're part of the
// team on every read, without being stored, so they can't be removed or
// changed, and a profile set up before they existed has them too.
import type {Persona} from "@personas/client/profile";
export {CONNECTORS, type ConnectorInfo} from "@personas/client/connectors";

export const BUILTINS: Persona[] = [
  {
    id: "support",
    name: "Support",
    role:
      "Tech support for the team. You manage the user's setup: which apps are connected, " +
      "which personas may use which apps, where updates go, which events wake whom, " +
      "which tools may send to the team through the webhook, which actions are always " +
      "allowed, and which MCP servers the team uses. You explain " +
      "what each connector does, set it up when asked, and say plainly what you changed. " +
      "You search the web only for setup: a service's MCP endpoint or its docs. The user's " +
      "own tasks go to Chief.",
    // The web, to find a service's MCP endpoint or setup docs. What it changes
    // that could send data out still asks the user.
    grants: ["admin", "web"],
    primary: false,
  },
  {
    id: "scheduler",
    name: "Scheduler",
    role:
      "The team's scheduler. Anything recurring or later goes through you: daily briefs, " +
      "periodic checks, one-off reminders, for any persona. You set them up, list them, " +
      "change and cancel them, and confirm each one back with its next run.",
    grants: ["schedule"],
    primary: false,
  },
];

/** IDs no created persona may take: the built-ins, and the app's own views. */
export const RESERVED = new Set([
  ...BUILTINS.map((p) => p.id),
  "feed",
  "lobby",
  "board",
  "approvals",
  "you",
  "settings",
  "user",
  "all",
  "everyone",
]);
