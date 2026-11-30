// A stand-in MCP server with OAuth, for trying MCP connectors without a real
// service: protected-resource and authorization-server metadata, dynamic client
// registration, PKCE, refresh tokens, and two tools (one read-only).
//   node --import tsx scripts/stub-mcp.ts [port]     STUB_MCP_TOKEN: a static token it also accepts
import {createHash, randomUUID} from "node:crypto";
import {createServer} from "node:http";

const port = Number(process.argv[2] ?? 19702);
const base = `http://localhost:${port}`;
const staticToken = process.env.STUB_MCP_TOKEN ?? "stub-static-token-0001";
const codes = new Map<string, {challenge: string; clientId: string}>();
const tokens = new Set<string>([staticToken]);
const refreshTokens = new Set<string>();
const notes: {title: string; body: string}[] = [{title: "Q1 plan", body: "Ship the lobby. Then MCP."}];

const tools = [
  {
    name: "search",
    description: "Search the notes by words in their title or body.",
    inputSchema: {type: "object", properties: {query: {type: "string"}}, required: ["query"]},
    annotations: {readOnlyHint: true},
  },
  {
    name: "create_note",
    description: "Create a note.",
    inputSchema: {type: "object", properties: {title: {type: "string"}, body: {type: "string"}}, required: ["title"]},
    annotations: {readOnlyHint: false},
  },
];

function call(name: string, args: Record<string, string>) {
  if (name === "search") {
    const q = (args.query ?? "").toLowerCase();
    const found = notes.filter((n) => `${n.title} ${n.body}`.toLowerCase().includes(q));
    return {content: [{type: "text", text: JSON.stringify(found)}]};
  }
  if (name === "create_note") {
    notes.push({title: args.title ?? "", body: args.body ?? ""});
    return {content: [{type: "text", text: `Created "${args.title}".`}]};
  }
  return {content: [{type: "text", text: `No tool ${name}`}], isError: true};
}

const json = (res: import("node:http").ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  res.writeHead(status, {"content-type": "application/json", ...headers}).end(JSON.stringify(body));

createServer((req, res) => {
  const url = new URL(req.url ?? "/", base);
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return json(res, 200, {resource: `${base}/mcp`, authorization_servers: [base]});
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        code_challenge_methods_supported: ["S256"],
      });
    if (url.pathname === "/register") return json(res, 201, {client_id: `client-${randomUUID().slice(0, 8)}`});
    if (url.pathname === "/authorize") {
      const challenge = url.searchParams.get("code_challenge");
      if (!challenge || url.searchParams.get("code_challenge_method") !== "S256") return json(res, 400, {error: "pkce required"});
      const code = randomUUID();
      codes.set(code, {challenge, clientId: url.searchParams.get("client_id") ?? ""});
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      console.log("authorize: consent given");
      return res.writeHead(302, {Location: back.toString()}).end();
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(raw);
      const issue = () => {
        const access = `stub-access-${randomUUID()}`;
        const refresh = `stub-refresh-${randomUUID()}`;
        tokens.add(access);
        refreshTokens.add(refresh);
        return {access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: Number(process.env.STUB_EXPIRES ?? 3600)};
      };
      if (form.get("grant_type") === "refresh_token") {
        if (!refreshTokens.has(form.get("refresh_token") ?? "")) return json(res, 400, {error: "invalid_grant"});
        console.log("token: refreshed");
        return json(res, 200, issue());
      }
      const code = codes.get(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      if (!code || createHash("sha256").update(verifier).digest("base64url") !== code.challenge || code.clientId !== form.get("client_id"))
        return json(res, 400, {error: "invalid_grant"});
      codes.delete(form.get("code")!);
      console.log("token: code exchanged with PKCE");
      return json(res, 200, issue());
    }
    if (url.pathname === "/mcp") {
      const auth = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!tokens.has(auth))
        return json(res, 401, {error: "unauthorized"}, {"www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`});
      if (req.method === "DELETE") return res.writeHead(200).end();
      if (req.method !== "POST") return res.writeHead(405).end();
      const message = JSON.parse(raw) as {id?: number; method: string; params?: {name?: string; arguments?: Record<string, string>; protocolVersion?: string}};
      if (message.id === undefined) return res.writeHead(202).end();
      const result =
        message.method === "initialize"
          ? {protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: {tools: {}}, serverInfo: {name: "stub-notes", version: "1"}}
          : message.method === "tools/list"
            ? {tools}
            : message.method === "tools/call"
              ? (console.log(`call: ${message.params?.name}`), call(message.params?.name ?? "", message.params?.arguments ?? {}))
              : message.method === "ping"
                ? {}
                : undefined;
      if (!result) return json(res, 200, {jsonrpc: "2.0", id: message.id, error: {code: -32601, message: "Method not found"}});
      return json(res, 200, {jsonrpc: "2.0", id: message.id, result}, message.method === "initialize" ? {"mcp-session-id": randomUUID()} : {});
    }
    res.writeHead(404).end();
  });
}).listen(port, () => console.log(`stub MCP on ${base}/mcp`));
