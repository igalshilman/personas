// The connected apps as tools. Each tool calls one handler of the user's World
// object: a journaled RPC, so after a crash a finished call is not made again.
// The call goes through the user's scope, like every call of theirs.
import {tool, type JsonValue, type Tool} from "@restatedev/agentlib";
import type {z} from "zod";
import {inScope} from "../scope.js";
import type {AppKind} from "@personas/client/profile";
import {worldContract} from "@personas/client/world";
import {realWeb, webTools} from "./web.js";
import {githubTools} from "./github.js";
import type * as restate from "@restatedev/restate-sdk-gen";

type WorldHandler = keyof (typeof worldContract)["_handlers"];

/** Each app's tools: the World handlers they call, and which ones need approval. */
const APPS: Record<AppKind, {read: WorldHandler[]; write: WorldHandler[]}> = {
  inbox: {read: ["searchInbox", "readEmail"], write: ["sendEmail"]},
  calendar: {read: ["listEvents", "findFreeSlots"], write: ["createEvent"]},
  slack: {read: ["searchSlack", "readThread"], write: ["postMessage"]},
  github: {read: ["listIssues", "readIssue"], write: ["commentOnIssue", "createIssue"]},
  web: {read: ["searchWeb", "fetchPage"], write: []},
};

/** An app's handlers as tools. Each call is a journaled RPC to the user's World object. */
export function appTools<C>(userId: string, app: AppKind, credential = false): Record<string, Tool<C>> {
  // With a real model, the web is the real one.
  if (app === "web" && realWeb()) return webTools<C>();
  // With a token saved, GitHub is the real one.
  if (app === "github" && credential) return githubTools<C>(userId);
  const {read, write} = APPS[app];
  const make = (handler: WorldHandler, needsApproval: boolean): Tool<C> => {
    // The handler's own description and input schema, from the contract.
    const descriptor = (worldContract as unknown as {
      _handlers: Record<string, {_description?: string; _inputSerde: {schema: z.ZodType}}>;
    })._handlers[handler]!;
    return tool({
      description: descriptor._description ?? handler,
      input: descriptor._inputSerde.schema,
      needsApproval,
      *execute(input) {
        const world = inScope().client(worldContract, userId) as unknown as Record<
          string,
          (input: unknown) => restate.Future<unknown>
        >;
        return ((yield* world[handler]!(input)) ?? null) as JsonValue;
      },
    }) as Tool<C>;
  };
  return Object.fromEntries([
    ...read.map((h) => [h, make(h, false)]),
    ...write.map((h) => [h, make(h, true)]),
  ]);
}
