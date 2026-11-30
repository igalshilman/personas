// Ana's profile: three personas, the apps they may use, where updates go,
// three routines and a Slack trigger. Used by setup.ts and scenario.ts.
import type {SetupInput} from "@personas/client/profile";

/** Just Chief, connected apps and where updates go: Ana builds the team by talking to Chief. */
export const starterProfile = (sinks: {owner: string; phone?: string}): SetupInput => ({
  ...sampleProfile(sinks),
  personas: [
    {
      id: "chief",
      name: "Chief",
      role:
        "Ana's chief of staff. Runs her day and her morning brief, and builds her team: when " +
        "she wants help with something no teammate covers, proposes a persona for it.",
      grants: ["calendar"],
      primary: true,
    },
  ],
  routines: [
    {
      id: "morning-brief",
      personaId: "chief",
      instruction: "Send Ana her morning brief.",
      when: {daily: {hour: 8, minute: 0, weekdaysOnly: true}},
    },
  ],
  triggers: [],
});

export const sampleProfile = (sinks: {owner: string; phone?: string}): SetupInput => ({
  facts: {name: "Ana", timezone: "UTC", slackUser: sinks.owner},
  personas: [
    {
      id: "chief",
      name: "Chief",
      role: "Ana's chief of staff. Sends the morning brief and keeps the others on track.",
      grants: ["calendar"],
      primary: true,
    },
    {
      id: "scout",
      name: "Scout",
      role: "Watches competitors' pricing and launches.",
      grants: ["web", "research", "slack"],
      primary: false,
    },
    {
      id: "inbox",
      name: "Inbox",
      role: "Triages Ana's email and answers what it can.",
      grants: ["inbox", "draft"],
      primary: false,
    },
  ],
  apps: ["inbox", "calendar", "slack", "web"],
  sinks: [
    {id: "slack-dm", kind: "slack", target: sinks.owner, routes: ["decision"]},
    ...(sinks.phone
      ? [{id: "phone", kind: "webhook" as const, target: sinks.phone, routes: ["done" as const]}]
      : []),
  ],
  routines: [
    {
      id: "morning-brief",
      personaId: "chief",
      instruction: "Send Ana her morning brief.",
      when: {daily: {hour: 8, minute: 0, weekdaysOnly: true}},
    },
    {
      id: "competitor-check",
      personaId: "scout",
      instruction: "Check competitors for changes.",
      when: {every: {minutes: 360}},
    },
    {
      id: "issue-digest",
      personaId: "scout",
      instruction: "Summarize new GitHub issues on acme/orbit.",
      when: {daily: {hour: 9, minute: 0, weekdaysOnly: true}},
    },
  ],
  triggers: [
    {
      id: "ask-scout",
      personaId: "scout",
      source: "slack",
      channel: "launch",
      phrase: "@scout",
      instruction: "Answer in a line.",
    },
  ],
});
