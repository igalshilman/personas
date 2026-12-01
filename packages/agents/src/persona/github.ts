// The real GitHub, for a user who saved a token. The token stays sealed in
// the Profile; a tool fetches the sealed blob and opens it only inside its
// `restate.run`, so neither the model nor the journal ever holds it. What the
// API returns is journaled, as with any tool.
import * as restate from "@restatedev/restate-sdk-gen";
import {TerminalError} from "@restatedev/restate-sdk";
import {tool, type Tool} from "@restatedev/agentlib";
import {z} from "zod";
import {profileContract} from "@personas/client/profile";
import {credentials} from "../sealed.js";
import {inScope} from "../scope.js";

const API = () => process.env.GITHUB_API_URL ?? "https://api.github.com";
const repo = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "owner/name")
  .describe("The repository, as owner/name.");

type Issue = {number: number; title: string; state: string; user?: {login: string}; body?: string | null; html_url: string; pull_request?: unknown};

/** One GitHub API call with the user's token, opened only here. */
async function github(sealed: string, method: string, path: string, body?: unknown): Promise<unknown> {
  if (!credentials) throw new TerminalError("The app can't open credentials: APP_SECRET is not set.");
  const {token} = credentials.openText<{token: string}>(sealed);
  const response = await fetch(`${API()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "personas-demo",
      ...(body ? {"Content-Type": "application/json"} : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  // Client errors won't change on a retry: tell the model why. Others: Restate retries.
  if (response.status === 404) throw new TerminalError(`Not found on GitHub: ${path}`);
  if (response.status >= 400 && response.status < 500) throw new TerminalError(await refusal(response, path, token));
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  return response.json();
}

/**
 * Why GitHub said no, for the model: GitHub's own message and what its headers
 * say, with the token scrubbed out. The SSO header's link isn't passed on: it
 * authorizes this token, and the user finds it in GitHub's settings instead.
 */
export async function refusal(response: Response, path: string, token: string): Promise<string> {
  const {status, headers} = response;
  let said = "";
  try {
    const body = (await response.json()) as {message?: unknown};
    if (typeof body.message === "string") said = body.message.slice(0, 300);
  } catch {
    // Not JSON: the status and headers say enough.
  }
  const notes: string[] = [];
  if (status === 401) notes.push("The token is wrong, expired or revoked: ask Support to replace it.");
  if (headers.get("x-github-sso")?.startsWith("required"))
    notes.push(
      "The organization uses SAML single sign-on: the user must authorize this token for it in GitHub " +
        "(Settings → Developer settings → the token → Configure SSO). Replacing the token won't help.",
    );
  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset"));
    notes.push(`GitHub's rate limit is used up${reset ? ` until ${new Date(reset * 1000).toISOString()}` : ""}.`);
  }
  const needs = headers.get("x-accepted-github-permissions");
  if (needs) notes.push(`This call needs the token permissions: ${needs.slice(0, 200)}.`);
  const text = [`GitHub answered ${status} for ${path}${said ? `: ${said}` : "."}`, ...notes].join(" ");
  return token ? text.split(token).join("[token]") : text;
}

function* call(userId: string, name: string, method: string, path: string, body?: unknown) {
  const saved = yield* inScope().client(profileContract, userId).credential({connector: "github"});
  if (!saved) throw new TerminalError("GitHub has no token: ask Support to set it up.");
  return yield* restate.run(() => github(saved.sealed, method, path, body), {name});
}

const brief = (i: Issue) => ({
  number: i.number,
  title: i.title,
  state: i.state,
  author: i.user?.login ?? "",
  url: i.html_url,
});

/** The GitHub app's tools when a token is saved: the same names as the sample ones. */
export function githubTools<C>(userId: string): Record<string, Tool<C>> {
  return {
    listIssues: tool({
      description: "List a repository's issues, newest first.",
      input: z.object({repo, state: z.enum(["open", "closed", "all"]).default("open"), limit: z.number().int().min(1).max(50).default(20)}),
      *execute({repo, state, limit}) {
        const issues = (yield* call(userId, "github: list issues", "GET", `/repos/${repo}/issues?state=${state}&per_page=${limit}`)) as Issue[];
        return issues.filter((i) => !i.pull_request).map(brief);
      },
    }),
    readIssue: tool({
      description: "Read one issue.",
      input: z.object({repo, number: z.number().int().min(1)}),
      *execute({repo, number}) {
        const i = (yield* call(userId, "github: read issue", "GET", `/repos/${repo}/issues/${number}`)) as Issue;
        return {...brief(i), body: (i.body ?? "").slice(0, 4000)};
      },
    }),
    commentOnIssue: tool({
      description: "Comment on an issue. The user approves first.",
      input: z.object({repo, number: z.number().int().min(1), body: z.string().min(1)}),
      needsApproval: true,
      *execute({repo, number, body}) {
        const c = (yield* call(userId, "github: comment", "POST", `/repos/${repo}/issues/${number}/comments`, {body})) as {html_url: string};
        return {commented: true, url: c.html_url};
      },
    }),
    createIssue: tool({
      description: "Open an issue. The user approves first.",
      input: z.object({repo, title: z.string().min(1), body: z.string().default("")}),
      needsApproval: true,
      *execute({repo, title, body}) {
        const i = (yield* call(userId, "github: create issue", "POST", `/repos/${repo}/issues`, {title, body})) as Issue;
        return brief(i);
      },
    }),
  };
}
