// The sample apps. Reads are shared handlers, so many agents read at once;
// writes are exclusive and quick. `stats` lets the scenario check that a crash
// did not repeat a fetch or a send.
import * as restate from "@restatedev/restate-sdk-gen";
import {worldContract, type WorldData, type WorldStats} from "@personas/client/world";
import {stateJson, unsealAll} from "../sealed.js";

const empty: WorldData = {inbox: [], calendar: [], slack: [], issues: [], web: []};
const noStats: WorldStats = {fetches: {}, sent: [], posted: [], created: []};

function* data(): restate.Operation<WorldData> {
  return (yield* restate.sharedState().get<WorldData>("data", stateJson)) ?? empty;
}
function* stats(): restate.Operation<WorldStats> {
  return (yield* restate.sharedState().get<WorldStats>("stats", stateJson)) ?? structuredClone(noStats);
}
function* record(change: (s: WorldStats) => void): restate.Operation<void> {
  const s = (yield* restate.state().get<WorldStats>("stats", stateJson)) ?? structuredClone(noStats);
  change(s);
  restate.state().set("stats", s, stateJson);
}
const matches = (text: string, query: string) =>
  query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .some((word) => text.toLowerCase().includes(word));

export const world = restate.implement(worldContract, {
  handlers: {
    *unseal() {
      return yield* unsealAll();
    },
    *searchInbox({query}) {
      return (yield* data()).inbox
        .filter((e) => !query || matches(`${e.from} ${e.subject} ${e.body}`, query))
        .map(({id, from, subject, newsletter}) => ({id, from, subject, newsletter}));
    },
    *readEmail({id}) {
      return (yield* data()).inbox.find((e) => e.id === id) ?? null;
    },
    *sendEmail({to, subject}) {
      yield* record((s) => s.sent.push({to, subject}));
      return {sent: true as const};
    },
    *listEvents({date}) {
      return (yield* data()).calendar.filter((e) => e.date === date);
    },
    *findFreeSlots({date, minutes}) {
      const busy = (yield* data()).calendar
        .filter((e) => e.date === date)
        .map((e) => [toMinutes(e.start), toMinutes(e.start) + e.minutes]);
      const free: string[] = [];
      for (let t = 9 * 60; t + minutes <= 17 * 60; t += 30)
        if (!busy.some(([from, to]) => t < to! && t + minutes > from!)) free.push(toClock(t));
      return free;
    },
    *createEvent(event) {
      const d = yield* data();
      restate.state().set("data", {...d, calendar: [...d.calendar, event]}, stateJson);
      yield* record((s) => s.created.push(`event: ${event.title}`));
      return {created: true as const};
    },
    *searchSlack({query}) {
      return (yield* data()).slack.filter((m) => matches(m.text, query));
    },
    *readThread({channel, ts}) {
      return (yield* data()).slack.filter(
        (m) => m.channel === channel && (m.ts === ts || m.threadTs === ts),
      );
    },
    *postMessage({channel, text}) {
      const d = yield* data();
      const ts = `${d.slack.length + 1}.0`;
      restate.state().set("data", {...d, slack: [...d.slack, {channel, ts, user: "agent", text}]}, stateJson);
      yield* record((s) => s.posted.push({channel, text}));
      return {ts};
    },
    *listIssues() {
      return (yield* data()).issues.map(({number, title}) => ({number, title}));
    },
    *readIssue({number}) {
      return (yield* data()).issues.find((i) => i.number === number) ?? null;
    },
    *commentOnIssue({number, body}) {
      const d = yield* data();
      const issues = d.issues.map((i) =>
        i.number === number ? {...i, comments: [...i.comments, body]} : i,
      );
      restate.state().set("data", {...d, issues}, stateJson);
      return {commented: true as const};
    },
    *createIssue({title, body}) {
      const d = yield* data();
      const number = Math.max(0, ...d.issues.map((i) => i.number)) + 1;
      restate
        .state()
        .set("data", {...d, issues: [...d.issues, {number, title, body, comments: []}]}, stateJson);
      yield* record((s) => s.created.push(`issue #${number}: ${title}`));
      return {number};
    },
    *searchWeb({query}) {
      return (yield* data()).web
        .filter((p) => matches(`${p.title} ${p.text}`, query))
        .map(({url, title}) => ({url, title}));
    },
    *fetchPage({url}) {
      yield* record((s) => (s.fetches[url] = (s.fetches[url] ?? 0) + 1));
      return (yield* data()).web.find((p) => p.url === url) ?? null;
    },
    *seed(fixtures) {
      restate.state().set("data", fixtures, stateJson);
      restate.state().set("stats", noStats, stateJson);
    },
    *stats() {
      return yield* stats();
    },
  },
});

const toMinutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
const toClock = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
