// MCP servers as a persona's tools. The user adds a server (through Support),
// signs in to it in the app (OAuth, or a token), and grants it to personas as
// `mcp:<id>`. Each turn lists the server's tools live; the ones the server
// doesn't mark read-only ask the user first. The credential stays sealed in
// the Profile and is opened only here, in memory, for the call: never in a
// prompt or a journal. An expired OAuth token is refreshed inside a journaled
// step, and stored again sealed.
import * as restate from "@restatedev/restate-sdk-gen";
import {TerminalError} from "@restatedev/restate-sdk";
import {tool, type JsonValue, type Tool} from "@restatedev/agentlib";
import {mcpTools} from "@restatedev/agentlib/mcp";
import {z} from "zod";
import {
  profileContract,
  type CredentialOutcome,
  type CredentialTarget,
  type McpServer,
} from "@personas/client/profile";
import {credentials} from "../sealed.js";
import {inScope} from "../scope.js";

/** What an OAuth sign-in leaves, sealed: enough to refresh it without the user. */
export type McpTokens = {
  accessToken?: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  tokenEndpoint?: string;
  clientId?: string;
  clientSecret?: string;
  resource?: string;
  /** A token or API key the user pasted. */
  token?: string;
};

/**
 * Asks the user for a credential in the app's dialog and waits, as an approval
 * does: until they save it, cancel, or 30 minutes pass.
 */
export function* waitForCredential(request: {
  userId: string;
  target: CredentialTarget;
  personaId: string;
  reason: string;
}): restate.Operation<CredentialOutcome> {
  const code = restate.rand().uuidv4().slice(0, 8);
  const signalName = `credential-${code}`;
  yield* inScope().client(profileContract, request.userId).requestCredential({
    code,
    connector: request.target,
    personaId: request.personaId,
    reason: request.reason,
    invocationId: restate.handlerRequest().id,
    signalName,
  });
  let outcome: CredentialOutcome | undefined;
  try {
    outcome = yield* restate.signal<CredentialOutcome>(signalName);
  } finally {
    // Interrupted while waiting: take the dialog down.
    if (!outcome) inScope().sendClient(profileContract, request.userId).closeCredentialRequest({code});
  }
  return outcome;
}

/** Refreshes an OAuth token at the server's token endpoint. Returns the new tokens. */
async function refreshed(tokens: McpTokens): Promise<McpTokens> {
  const response = await fetch(tokens.tokenEndpoint!, {
    method: "POST",
    headers: {Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken!,
      client_id: tokens.clientId ?? "",
      ...(tokens.clientSecret ? {client_secret: tokens.clientSecret} : {}),
      ...(tokens.resource ? {resource: tokens.resource} : {}),
    }),
  });
  // A refused refresh won't improve on a retry: the user signs in again.
  if (response.status >= 400 && response.status < 500) throw new TerminalError(`The refresh was refused (${response.status})`);
  if (!response.ok) throw new Error(`The token endpoint answered ${response.status}`);
  const body = (await response.json()) as {access_token?: string; refresh_token?: string; expires_in?: number};
  if (!body.access_token) throw new TerminalError("The refresh returned no token");
  return {
    ...tokens,
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? tokens.refreshToken,
    expiresAt: body.expires_in ? Date.now() + body.expires_in * 1000 : undefined,
  };
}

/** The access token for a server, refreshed first when it's about to expire. */
function* mcpToken(userId: string, id: string): restate.Operation<string | undefined> {
  const saved = yield* inScope().client(profileContract, userId).mcpCredential({id});
  if (!saved || !credentials) return undefined;
  const tokens = credentials.openText<McpTokens>(saved.sealed);
  if (tokens.token) return tokens.token;
  const now = yield* restate.date().now();
  if (tokens.refreshToken && tokens.tokenEndpoint && tokens.expiresAt && now > tokens.expiresAt - 60_000) {
    // Sealed inside the step: the journal holds only ciphertext.
    const sealed = yield* restate.run(async () => credentials!.sealText(await refreshed(tokens)), {
      name: `mcp-${id}-refresh`,
    });
    inScope().sendClient(profileContract, userId).storeMcpToken({id, sealed});
    return credentials.openText<McpTokens>(sealed).accessToken;
  }
  return tokens.accessToken;
}

/**
 * The tools of every MCP server this persona is granted, for one turn. A server
 * that can't be reached is left out of this turn, and named in `missing`.
 */
export function* mcpToolsFor(request: {
  userId: string;
  personaId: string;
  grants: string[];
  servers: McpServer[];
}): restate.Operation<{tools: Record<string, Tool<unknown>>; missing: string[]; close(): restate.Operation<void>}> {
  const tools: Record<string, Tool<unknown>> = {};
  const missing: string[] = [];
  const sets: {close(): restate.Operation<void>}[] = [];
  for (const server of request.servers) {
    if (!request.grants.includes(`mcp:${server.id}`)) continue;
    try {
      const set = yield* mcpTools({
        url: server.url,
        namespace: server.id,
        protocol: "stateful",
        deferred: false,
        token: () => mcpToken(request.userId, server.id),
        // Not signed in, or signed out: the user signs in in the app, and the call goes on.
        *onAuthorizationRequired() {
          const outcome = yield* waitForCredential({
            userId: request.userId,
            target: `mcp:${server.id}`,
            personaId: request.personaId,
            reason: `To use ${server.name}.`,
          });
          if (outcome !== "saved") throw new TerminalError(`Not signed in to ${server.name} (${outcome}).`);
        },
      });
      sets.push(set);
      for (const [name, remote] of Object.entries(set.tools)) {
        tools[name] = server.readOnly.includes(name.slice(server.id.length + 1))
          ? remote
          : askFirst(remote);
      }
    } catch (error) {
      if (!(error instanceof TerminalError)) throw error;
      missing.push(`${server.name}: ${error.message}`);
    }
  }
  return {
    tools,
    missing,
    *close() {
      for (const set of sets) yield* set.close();
    },
  };
}

/** The same remote tool, but the user approves each call: it may change things. */
function askFirst(remote: Tool<unknown>): Tool<unknown> {
  return tool({
    description: remote.description,
    input: z.fromJSONSchema(remote.inputSchema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodType<JsonValue>,
    needsApproval: true,
    *execute(input, context) {
      return yield* remote.execute(input as JsonValue, context);
    },
  }) as Tool<unknown>;
}
