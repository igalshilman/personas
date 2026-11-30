// Network helpers for remote MCP servers, used by the app (when Support adds a
// server) and by the UI server (when the user signs in to one).
import {TerminalError} from "@restatedev/restate-sdk";
import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";

/**
 * Which of a server's tools it marks read-only. Called with the token in hand,
 * right after the user signs in, or when the server needs no sign-in.
 */
export async function readOnlyTools(url: string, token?: string): Promise<string[]> {
  const client = new Client({name: "personas", version: "0.0.1"}, {capabilities: {}});
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    ...(token ? {authProvider: {token: async () => token}} : {}),
  });
  await client.connect(transport);
  try {
    const {tools} = await client.listTools();
    return tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  } finally {
    await client.close();
  }
}

/**
 * What a server needs to sign in: nothing, OAuth (it publishes protected-resource
 * metadata), or a token. Probes with an MCP `initialize`, as a client would.
 */
export async function probeAuth(url: string): Promise<"none" | "oauth" | "token"> {
  const response = await fetch(url, {
    method: "POST",
    headers: {"Content-Type": "application/json", Accept: "application/json, text/event-stream"},
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "personas", version: "0.0.1"}},
    }),
  });
  await response.body?.cancel();
  if (response.ok) return "none";
  if (response.status !== 401 && response.status !== 403)
    throw new TerminalError(`The server answered ${response.status}: is it an MCP server?`);
  return (await protectedResource(url, response.headers.get("www-authenticate"))) ? "oauth" : "token";
}

/** The server's OAuth protected-resource metadata (RFC 9728), if it has any. */
export async function protectedResource(
  url: string,
  challenge?: string | null,
): Promise<{authorization_servers?: string[]; resource?: string} | undefined> {
  const u = new URL(url);
  const candidates = [
    /resource_metadata="([^"]+)"/.exec(challenge ?? "")?.[1],
    `${u.origin}/.well-known/oauth-protected-resource${u.pathname === "/" ? "" : u.pathname}`,
    `${u.origin}/.well-known/oauth-protected-resource`,
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    const response = await fetch(candidate, {headers: {Accept: "application/json"}}).catch(() => undefined);
    if (!response?.ok) continue;
    const body = (await response.json().catch(() => undefined)) as {authorization_servers?: string[]} | undefined;
    if (body?.authorization_servers?.length) return body;
  }
  return undefined;
}
