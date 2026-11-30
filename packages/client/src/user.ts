// One user's objects, as a client outside Restate reaches them: every call goes
// into the user's scope, where only their objects answer.
import type {Ingress} from "@restatedev/restate-sdk-clients";
import {boardContract} from "./board.js";
import {lobbyContract} from "./lobby.js";
import {personaContract} from "./persona.js";
import {personaKey, profileContract} from "./profile.js";
import {ME, scopeOf} from "./scope.js";

export function forUser(ingress: Ingress, userId: string) {
  const scoped = ingress.scope(scopeOf(userId));
  return {
    scoped,
    profile: scoped.client(profileContract, ME),
    lobby: scoped.client(lobbyContract, ME),
    board: scoped.client(boardContract, ME),
    persona: (id: string) => scoped.client(personaContract, personaKey(id)),
  };
}

export type UserClients = ReturnType<typeof forUser>;
