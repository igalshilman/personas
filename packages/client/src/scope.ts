// Each user's agents live in a Restate scope of their own. An object in one
// scope is a different object from the same key in another, so the scope says
// whose an object is, and keys don't name the user.
import {createHash} from "node:crypto";

/**
 * The key of each object a user has one of (Profile, Lobby, World). The scope
 * says whose it is, so keys don't name the user: personas are keyed by their
 * own ID, Slack threads by channel and timestamp.
 */
export const ME = "me";

/** A user's scope: a hash of their user ID, within Restate's 36 characters of [a-zA-Z0-9_.-]. */
export const scopeOf = (userId: string) =>
  "u" + createHash("sha256").update(userId.toLowerCase()).digest("hex").slice(0, 32);
