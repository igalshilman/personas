// The apps a user connects: inbox, calendar, Slack, GitHub and the web. In the
// demo they are one virtual object per user, filled with sample data, so it runs
// without accounts. (GitHub turns real once the user saves a token.) Personas reach them only through tools made from this contract
// (see persona/tools.ts), each call a journaled RPC: after a crash, a call that
// finished is not made again.
import * as restate from "@restatedev/restate-sdk-gen";
import {z} from "zod";

export const email = z.object({
  id: z.string(),
  from: z.string(),
  subject: z.string(),
  body: z.string(),
  newsletter: z.boolean().default(false),
});
export const calendarEvent = z.object({
  title: z.string(),
  date: z.string().describe("YYYY-MM-DD"),
  start: z.string().describe("HH:MM, UTC"),
  minutes: z.number().int(),
});
export const slackMessage = z.object({
  channel: z.string(),
  ts: z.string(),
  user: z.string(),
  text: z.string(),
  threadTs: z.string().optional(),
});
export const issue = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string(),
  comments: z.array(z.string()).default([]),
});
export const page = z.object({url: z.string(), title: z.string(), text: z.string()});

export const worldData = z.object({
  inbox: z.array(email),
  calendar: z.array(calendarEvent),
  slack: z.array(slackMessage),
  issues: z.array(issue),
  web: z.array(page),
});
export type WorldData = z.infer<typeof worldData>;

/** What the apps recorded: how often each page was fetched, and what was sent. */
export type WorldStats = {
  fetches: Record<string, number>;
  sent: {to: string; subject: string}[];
  posted: {channel: string; text: string}[];
  created: string[];
};

const read = <I extends z.ZodType, O extends z.ZodType>(description: string, input: I, output: O) =>
  restate.iface.shared.schemas({description, input, output});
const write = <I extends z.ZodType, O extends z.ZodType>(
  description: string,
  input: I,
  output: O,
) => restate.iface.schemas({description, input, output});

export const worldContract = restate.iface.object("World", {
  unseal: restate.iface.json<void, number>({description: "Rewrite state an earlier version sealed as plain JSON. Admin."}),
  // Inbox
  searchInbox: read(
    "Search the inbox. Returns id, sender, subject and whether it is a newsletter.",
    z.object({query: z.string().default("").describe("Words to match; empty lists all.")}),
    z.array(
      z.object({id: z.string(), from: z.string(), subject: z.string(), newsletter: z.boolean()}),
    ),
  ),
  readEmail: read("Read one email.", z.object({id: z.string()}), email.nullable()),
  sendEmail: write(
    "Send an email from the user's address.",
    z.object({to: z.string(), subject: z.string(), body: z.string()}),
    z.object({sent: z.literal(true)}),
  ),
  // Calendar
  listEvents: read(
    "List calendar events on a day.",
    z.object({date: z.string().describe("YYYY-MM-DD")}),
    z.array(calendarEvent),
  ),
  findFreeSlots: read(
    "Find free slots between 09:00 and 17:00 UTC on a day.",
    z.object({date: z.string(), minutes: z.number().int().min(15)}),
    z.array(z.string()),
  ),
  createEvent: write(
    "Add an event to the calendar.",
    calendarEvent,
    z.object({created: z.literal(true)}),
  ),
  // Slack
  searchSlack: read("Search Slack messages.", z.object({query: z.string()}), z.array(slackMessage)),
  readThread: read(
    "Read a Slack thread.",
    z.object({channel: z.string(), ts: z.string()}),
    z.array(slackMessage),
  ),
  postMessage: write(
    "Post a message to a Slack channel.",
    z.object({channel: z.string(), text: z.string()}),
    z.object({ts: z.string()}),
  ),
  // GitHub
  listIssues: read(
    "List open issues in the team's repository.",
    z.object({}),
    z.array(z.object({number: z.number(), title: z.string()})),
  ),
  readIssue: read(
    "Read an issue and its comments.",
    z.object({number: z.number().int()}),
    issue.nullable(),
  ),
  commentOnIssue: write(
    "Comment on an issue.",
    z.object({number: z.number().int(), body: z.string()}),
    z.object({commented: z.literal(true)}),
  ),
  createIssue: write(
    "Open an issue.",
    z.object({title: z.string(), body: z.string()}),
    z.object({number: z.number()}),
  ),
  // Web
  searchWeb: read(
    "Search the web. Returns URLs and titles.",
    z.object({query: z.string()}),
    z.array(z.object({url: z.string(), title: z.string()})),
  ),
  fetchPage: write("Fetch a web page's text.", z.object({url: z.string()}), page.nullable()),
  // Setup and inspection
  seed: restate.iface.json<WorldData, void>({description: "Replace the sample data."}),
  stats: restate.iface.shared.json<void, WorldStats>({description: "What the apps recorded."}),
});
