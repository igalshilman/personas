// The Thread object: a Slack thread as its own conversation with the user's
// primary persona, which answers, or hands the work to a teammate and posts
// what comes back. `message` is shared, so it answers while a turn runs: a
// reply in the thread steers the turn, and "stop" stops it.
import * as restate from "@restatedev/restate-sdk-gen";
import {TerminalError} from "@restatedev/restate-sdk";
import {outboxContract} from "../outbox.js";
import {parseAnswer} from "../profile/answers.js";
import {profileContract} from "@personas/client/profile";
import type {Outcome} from "@personas/client/persona";
import {activeTurn, PRELOAD, runTurn, steer, stop, tookAsSteering} from "../persona/turn.js";
import {splitThreadKey, threadContract} from "@personas/client/thread";
import {stateJson, unsealAll} from "../sealed.js";
import {inScope} from "../scope.js";

/** Who started the thread: they, and the owner, may stop its work. */
const REQUESTER = "requester";

export const thread = restate.implement(threadContract, {
  handlers: {
    *unseal() {
      return yield* unsealAll();
    },
    *message({ts, user, text, mention}) {
      const key = restate.handlerRequest().key!;
      const {userId, channel} = splitThreadKey(key);
      // An answer to an approval card. The Profile checks who may answer.
      const answer = parseAnswer(text);
      if (answer) {
        inScope().sendClient(profileContract, userId).decide({...answer, by: user});
        return {action: "answered" as const};
      }
      const requester = yield* restate.sharedState().get<string>(REQUESTER, stateJson);
      // A thread we were never asked into: an ordinary event, for the triggers.
      if (!requester && !mention) {
        inScope()
          .sendClient(profileContract, userId)
          .ingest({id: `slack-${channel}-${ts}`, source: "slack", actor: user, channel, text});
        return {action: "ignored" as const};
      }
      if (isStop(text)) {
        const {facts} = yield* inScope().client(profileContract, userId).snapshot();
        if (user !== requester && user !== facts.slackUser) return {action: "ignored" as const};
        yield* stop(`Stopped in Slack by ${user}.`);
        return {action: "stopped" as const};
      }
      const slack = inScope().sendClient(outboxContract);
      slack.react({channel, ts, name: "eyes"});
      // Like a chat: always queue a turn, and steer the running one if there is one.
      inScope().sendClient(threadContract, key).turn({id: ts, kind: "slack", from: user, text});
      return {action: (yield* steer(text, ts)) ? ("steered" as const) : ("queued" as const)};
    },

    *turn(work) {
      if (yield* tookAsSteering(work))
        return {status: "skipped" as const, text: "Already taken as steering."};
      const key = restate.handlerRequest().key!;
      const {userId, channel, ts} = splitThreadKey(key);
      if (work.kind === "slack" && !(yield* restate.state().get<string>(REQUESTER, stateJson)))
        restate.state().set(REQUESTER, work.from ?? "", stateJson);
      const slack = inScope().client(outboxContract);
      // The placeholder's timestamp is journaled, so the answer always edits the
      // message this turn posted, even after a crash.
      const placeholder = yield* slack.post({channel, threadTs: ts, text: "Working on it…"});
      const done = (text: string, outcome: Outcome["status"]) => {
        const send = inScope().sendClient(outboxContract);
        send.update({channel, ts: placeholder.ts, text});
        if (work.kind === "slack") send.react({channel, ts: work.id, name: reaction(outcome)});
      };
      try {
        const end = yield* runTurn(userId, (s) => s.personas.find((p) => p.primary), work, {
          kind: "thread",
          key,
          channel,
          ts,
        });
        if (!end) {
          done("No agent can answer here yet.", "failed");
          return {status: "skipped" as const, text: "No primary persona."};
        }
        done(end.text, end.status);
        return {status: end.status, text: end.text};
      } catch (error) {
        if (error instanceof TerminalError) done(`Failed: ${error.message}`, "failed");
        throw error;
      }
    },

    *status() {
      return {
        active: yield* activeTurn(),
        requester: (yield* restate.sharedState().get<string>(REQUESTER, stateJson)) ?? undefined,
      };
    },
  },
  options: {
    state: {preload: [...PRELOAD, REQUESTER]},
    handlers: {message: {shared: true}, status: {shared: true}},
  },
});

const isStop = (text: string) => /^\s*(stop|cancel)\s*$/i.test(text);

function reaction(status: Outcome["status"]): string {
  if (status === "completed") return "white_check_mark";
  if (status === "interrupted") return "black_square_for_stop";
  return "x";
}
