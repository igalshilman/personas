// Each user's agents live in a Restate scope of their own: their Profile,
// personas, lobby, Slack threads and sample apps, and every invocation between
// them. A scope keeps a user's resources together on the server, and an object
// in one scope is a different object from the same key in another: the same
// key can't reach across users.
//
// Calls don't inherit their caller's scope, so every call and send goes
// through `inScope()`. The `isolation` hook enforces it: a user's object
// answers only inside a scope, or fails with 403 before the handler runs.
import {ME, scopeOf} from "@personas/client/scope";
import * as restate from "@restatedev/restate-sdk-gen";
import {TerminalError, type HooksProvider} from "@restatedev/restate-sdk";

export {ME, scopeOf};

/** This invocation's scope. Every call and send goes through it, so it stays in it. */
export function inScope(): restate.ScopedOperations {
  const scope = (restate.handlerRequest() as {scope?: string}).scope;
  if (!scope) throw new TerminalError("This invocation has no scope.", {errorCode: 403});
  return restate.scope(scope);
}

/** The objects that belong to one user: they exist only inside a user's scope. */
const OWNED = new Set(["Profile", "Persona", "Lobby", "Board", "World", "Thread"]);
/** Services that run for a user, called from inside their scope. */
const SCOPED = new Set(["Requests", "Researcher", "Outbox"]);

/**
 * Isolation, for every handler of every service: a user's object answers only
 * in that user's scope, and the services that work for a user only inside some
 * user's scope. Webhooks come from outside and pick the scope themselves.
 */
export const isolation: HooksProvider = ({request}) => ({
  interceptor: {
    handler: async (next) => {
      const {service, key} = request.target;
      // A key means something only inside a scope: Persona/chief in one user's
      // scope is a different object from Persona/chief in another's. Outside any
      // scope, no user object answers.
      if (OWNED.has(service) && !request.scope) {
        throw new TerminalError(`${service}/${key} exists only inside a user's scope.`, {errorCode: 403});
      } else if (SCOPED.has(service) && !request.scope) {
        throw new TerminalError(`${service} runs only inside a user's scope.`, {errorCode: 403});
      }
      return next();
    },
  },
});
