// A model that plays the demo scenario, so it runs without a model key. Turn it
// on with SCRIPTED_MODEL=1. Each answer depends only on the request, so when a
// crash makes Restate re-run a step, the step gets the same answer.
// SCRIPTED_DELAY_MS slows the researchers' last step, to leave time to kill
// the process while they run.
import {journaledModel, type Message, type ModelResponse} from "@restatedev/agentlib";

export const scriptedModel = journaledModel(async (request) => {
  const turn = currentTurn(request.messages);
  const instructions = request.instructions ?? "";
  if (instructions.includes("You research one topic")) return await researcher(turn);
  // A stopped or interrupted run asks once more, without tools, for a summary.
  const last = request.messages.at(-1);
  if (last?.role === "user" && last.content.startsWith("The run stopped"))
    return final("Stopped before finishing; nothing was changed.");
  const name = /^You are (\w+), one of/.exec(instructions)?.[1];
  // A task on the board: Scout takes pricing work; everyone else passes.
  const task = /^\[task (t\d+)( to everyone,)?/.exec(turn.input);
  if (name && task) return onTask(name, task[1]!, !!task[2], turn);
  // A lobby message to everyone: Chief answers it; the others pass.
  if (name && name !== "Chief" && turn.input.startsWith("[lobby to everyone")) {
    if (!turn.called("pass")) return calls(turn, [["pass", {}]]);
    return final("pass");
  }
  if (name === "Chief") return chief(turn);
  if (name === "Support") return support(turn);
  if (name === "Scheduler") return scheduler(turn);
  if (name === "Scout") return scout(turn, note(instructions, "competitors"));
  if (name === "Triage") return triage(turn);
  // Travel knows Ana's home airport from the team note Chief saved.
  if (name === "Travel")
    return final(`Watching flights from ${note(instructions, "home_airport") ?? "somewhere"}.`);
  // Compaction and anything unexpected.
  return final("Noted.");
});

type Turn = ReturnType<typeof currentTurn>;

/** A note from the prompt's notes, which show each as `- key: "note"`. */
function note(instructions: string, key: string): string | undefined {
  const line = new RegExp(`^- ${key}: (.*)$`, "m").exec(instructions)?.[1];
  return line === undefined ? undefined : (JSON.parse(line) as string);
}

function chief(turn: Turn): ModelResponse {
  // Teammates' reports, from an earlier `message`: pass them on.
  if (turn.input.startsWith("[replies"))
    return final(`Here's what they found:\n${turn.input.split("\n").slice(1).join("\n")}`);
  if (turn.input.startsWith("[slack")) return chiefInSlack(turn);
  // The user greets the lobby: Chief answers, and brings Triage in.
  if (turn.input.startsWith("[lobby")) return final("Morning! @triage, anything urgent in the issues?");
  if (turn.input.startsWith("[chat]") && /add a persona/i.test(turn.input)) {
    if (!turn.called("createPersona"))
      return calls(turn, [
        [
          "createPersona",
          {
            id: "travel",
            name: "Travel",
            role: "Watches flight prices for Ana's trips and tells her when one drops.",
            grants: ["web", "research"],
            firstTask: "Check flight prices to Lisbon now, and tell Ana what you found.",
          },
        ],
      ]);
    if (turn.outcome("createPersona") !== "success") return final("I didn't add it.");
    // Its routine is Scheduler's job.
    if (!turn.called("ask"))
      return calls(turn, [
        ["ask", {persona: "scheduler", request: "Every 6 hours, have travel check flight prices to Lisbon."}],
      ]);
    return final(
      turn.outcome("ask") === "success"
        ? "Travel joined the team and is checking flights now; Scheduler set it to check every 6 hours."
        : "Travel joined the team, but Scheduler couldn't set its routine.",
    );
  }
  // "Remember for everyone": a team note, which every teammate sees from then on.
  if (turn.input.startsWith("[chat]") && /everyone/i.test(turn.input)) {
    if (!turn.called("remember"))
      return calls(turn, [["remember", {key: "home_airport", note: "BER", team: true}]]);
    return final("Noted for the whole team: your home airport is BER.");
  }
  if (turn.input.startsWith("[chat]") && /Lena/.test(turn.input)) {
    if (!turn.called("message"))
      return calls(turn, [
        [
          "message",
          {
            to: ["scout", "triage"],
            request: "What should Ana know before her call with Lena from BigCo?",
          },
        ],
      ]);
    return final("Asked Scout and Triage; their answers follow.");
  }
  if (!turn.input.startsWith("[routine]")) return final(`Noted: ${turn.input}`);
  if (!turn.called("ask"))
    return calls(turn, [
      ["ask", {persona: "scout", request: "What changed with our competitors since yesterday?"}],
      ["ask", {persona: "triage", request: "What in the issues needs me today? Handle what you can."}],
    ]);
  const [competitors, issues] = turn.results("ask").map(reportText);
  return final(`Morning brief\n• Competitors: ${competitors}\n• Issues: ${issues}`);
}

/** Support: connects what it's asked to, and changes who may use what. */
function support(turn: Turn): ModelResponse {
  // An MCP server: added, then signed in to in the app.
  const mcp = /add the MCP server (\S+) as (\w+)/i.exec(turn.input);
  if (mcp) {
    if (!turn.called("addMcpServer")) return calls(turn, [["addMcpServer", {url: mcp[1], name: mcp[2]}]]);
    return final(turn.outcome("addMcpServer") === "success" ? `${mcp[2]} is added and signed in.` : `Couldn't add ${mcp[2]}.`);
  }
  // A webhook key: made, and copied by the user from Settings, never in chat.
  const hook = /webhook key for (\w+)(?: to (\w+))?/i.exec(turn.input);
  if (hook) {
    const [, name, to] = hook;
    if (!turn.called("createWebhookKey"))
      return calls(turn, [["createWebhookKey", {name: `${name} alerts`, ...(to ? {to: to.toLowerCase()} : {})}]]);
    return final(
      turn.outcome("createWebhookKey") === "success"
        ? `Made a webhook key for ${name}. Copy it from Settings → Webhook, and send it in the x-personas-key header.`
        : "I didn't make a key.",
    );
  }
  // A token: asked for in the app, never in chat.
  if (/token/i.test(turn.input)) {
    if (!turn.called("requestCredential"))
      return calls(turn, [["requestCredential", {connector: "github", reason: "To read and file issues in your repositories."}]]);
    return final(turn.outcome("requestCredential") === "success" ? "Your GitHub token is saved; GitHub is connected." : "No token saved.");
  }
  const grant = /let (\w+) use (\w+)/i.exec(turn.input);
  if (grant) {
    const [, persona, app] = grant;
    if (!turn.called("grantApp"))
      return calls(turn, [["grantApp", {personaId: persona!.toLowerCase(), grant: app!.toLowerCase()}]]);
    return final(turn.outcome("grantApp") === "success" ? `${persona} can use ${app} now.` : `Couldn't change that.`);
  }
  const app = /connect (\w+)/i.exec(turn.input)?.[1]?.toLowerCase();
  if (!app) return final("Your setup is fine.");
  if (!turn.called("connectApp")) return calls(turn, [["connectApp", {app}]]);
  return final(turn.outcome("connectApp") === "success" ? `${app} is connected.` : `Couldn't connect ${app}.`);
}

/** Scheduler: sets the routine it's asked for. */
function scheduler(turn: Turn): ModelResponse {
  if (!/every 6 hours/i.test(turn.input)) return final("Nothing to schedule.");
  if (!turn.called("schedule"))
    return calls(turn, [
      [
        "schedule",
        {for: "travel", instruction: "Check flight prices to Lisbon.", when: {every: {minutes: 360}}},
      ],
    ]);
  return final(
    turn.outcome("schedule") === "success"
      ? "Scheduled: Travel checks flights to Lisbon every 6 hours."
      : "Couldn't schedule it.",
  );
}

/** In a Slack thread, Chief files bugs itself and hands questions to Scout. */
function chiefInSlack(turn: Turn): ModelResponse {
  const bug = /file a bug: (.+)$/im.exec(turn.input)?.[1];
  if (bug) {
    const title = bug.charAt(0).toUpperCase() + bug.slice(1);
    if (!turn.called("createIssue")) return calls(turn, [["createIssue", {title, body: "Reported in #launch."}]]);
    const filed = turn.results("createIssue")[0] as {number?: number} | undefined;
    return final(turn.outcome("createIssue") === "success" ? `Filed: #${filed?.number} ${title}` : "Not filed.");
  }
  if (!turn.input.includes("?")) return final("👍");
  if (!turn.called("message"))
    return calls(turn, [
      ["message", {to: ["scout"], request: turn.input.replace(/^\[[^\]]*\]\s*/, "")}],
    ]);
  return final("Asking Scout; the answer follows here.");
}

/** `known`: the note Scout saved last time, from its prompt. */
function scout(turn: Turn, known: string | undefined): ModelResponse {
  // The Notes MCP server's tools: a search runs freely, a new note asks first.
  const search = /search notes for (\w+)/i.exec(turn.input)?.[1];
  if (search) {
    if (!turn.called("notes_search")) return calls(turn, [["notes_search", {query: search}]]);
    return final(`Found: ${JSON.stringify(turn.results("notes_search")[0])}`);
  }
  const note = /add a note: (.+)/i.exec(turn.input)?.[1];
  if (note) {
    if (!turn.called("notes_create_note")) return calls(turn, [["notes_create_note", {title: note}]]);
    return final(turn.outcome("notes_create_note") === "success" ? `Added the note "${note}".` : "I didn't add it.");
  }
  const repo = /issues in ([\w.-]+\/[\w.-]+)/.exec(turn.input)?.[1];
  if (repo) {
    if (!turn.called("listIssues")) return calls(turn, [["listIssues", {repo}]]);
    const issues = (turn.results("listIssues")[0] ?? []) as {number: number; title: string}[];
    return final(issues.map((i) => `#${i.number} ${i.title}`).join("; ") || "No open issues.");
  }
  const routine = turn.input.startsWith("[routine]");
  // Not connected: Scout has no GitHub tools, so the run fails, and says why.
  if (routine && /GitHub/.test(turn.input)) {
    if (!turn.called("reportFailure"))
      return calls(turn, [
        ["reportFailure", {reason: "GitHub isn't one of my apps, so I can't read the issues."}],
      ]);
    return final("Couldn't read the GitHub issues.");
  }
  // Fresh research for the routine and the brief; anything else from memory.
  if (!routine && !/since yesterday/.test(turn.input))
    return final(known ? `From my notes: ${known}` : "No notes yet.");
  if (!turn.called("research"))
    return calls(turn, [
      ["research", {topics: ["Northwind pricing", "Zephyr pricing", "Kite changelog"]}],
    ]);
  const reports = (turn.results("research")[0] ?? []) as {topic: string; report: string}[];
  const summary = reports.map((r) => r.report).join(" ");
  // The routine compares with what it found last time: nothing new, nothing to say.
  if (routine && known === summary) {
    if (!turn.called("noUpdate")) return calls(turn, [["noUpdate", {found: summary}]]);
    return final("No changes since my last check.");
  }
  if (!turn.called("remember"))
    return calls(turn, [["remember", {key: "competitors", note: summary}]]);
  return final(summary);
}

/** Triage: answers the customer's bug when the brief asks it to act; otherwise sums up. */
function triage(turn: Turn): ModelResponse {
  if (!turn.called("listIssues")) return calls(turn, [["listIssues", {}]]);
  // Only the brief asks Triage to act; other questions get a summary.
  if (!turn.input.includes("Handle what you can"))
    return final("Lena (BigCo) reported #41: export fails over 10 MB; they need it before their Q1 renewal.");
  if (!turn.called("commentOnIssue"))
    return calls(turn, [
      ["commentOnIssue", {number: 41, body: "Thanks Lena: we reproduced it, and a fix ships by Friday."}],
    ]);
  const answered = turn.outcome("commentOnIssue") === "success";
  const parts = [answered ? "Answered #41 (BigCo's export bug): a fix ships by Friday." : "Drafted an answer on #41; not posted."];
  // Steering arrives as a user message in the middle of the turn.
  if (!turn.steering.some((t) => /feature request/i.test(t))) parts.push("Feature requests: #42 dark mode.");
  return final(parts.join(" "));
}

async function researcher(turn: Turn): Promise<ModelResponse> {
  const topic = turn.input;
  if (!turn.called("searchWeb")) return calls(turn, [["searchWeb", {query: topic}]]);
  if (!turn.called("fetchPage")) {
    const found = (turn.results("searchWeb")[0] ?? []) as {url: string; title: string}[];
    const first = topic.split(" ")[0]!.toLowerCase();
    const page = found.find((p) => p.title.toLowerCase().includes(first)) ?? found[0];
    if (!page) return final(`Nothing found on ${topic}.`);
    return calls(turn, [["fetchPage", {url: page.url}]]);
  }
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.SCRIPTED_DELAY_MS ?? 0)));
  const page = turn.results("fetchPage")[0] as {url: string; text: string} | null;
  return final(page ? `${page.text} (${page.url})` : `Nothing found on ${topic}.`);
}

/** The turn's input, what the model called since, and steering that arrived. */
function currentTurn(messages: readonly Message[]) {
  const start = messages.findLastIndex((m) => m.role === "user" && m.content.startsWith("["));
  const from = start < 0 ? messages.findLastIndex((m) => m.role === "user") : start;
  const input = from < 0 ? "" : (messages[from] as {content: string}).content;
  const since = messages.slice(from + 1);
  // Results in the order the model asked for them, not the order they finished.
  const callIds = since.flatMap((m) => (m.role === "assistant" ? (m.calls ?? []) : []));
  const tool = (name: string) =>
    callIds
      .filter((c) => c.name === name)
      .flatMap((c) =>
        since.filter(
          (m): m is Extract<Message, {role: "tool"}> => m.role === "tool" && m.callId === c.id,
        ),
      );
  return {
    input,
    length: messages.length,
    steering: since.filter((m) => m.role === "user").map((m) => (m as {content: string}).content),
    called: (name: string) =>
      since.some((m) => m.role === "assistant" && (m.calls ?? []).some((c) => c.name === name)),
    results: (name: string) =>
      tool(name).map((m) => (m.result.status === "success" ? m.result.output : m.result)),
    outcome: (name: string) => tool(name).at(-1)?.result.status,
  };
}

function calls(turn: Turn, list: [string, Record<string, unknown>][]): ModelResponse {
  // IDs unique across the whole conversation: agentlib rejects a reused one.
  return {
    type: "tool_calls",
    calls: list.map(([name, input], i) => ({
      id: `call-${turn.length}-${i}`,
      name,
      input: input as never,
    })),
  };
}

function final(text: string): ModelResponse {
  return {type: "final", text};
}

/** An `ask` result: the teammate's outcome, or why there is none. */
function reportText(result: unknown): string {
  if (result && typeof result === "object" && "text" in result) return String(result.text);
  if (result && typeof result === "object" && "message" in result)
    return `no report (${String(result.message)})`;
  return "no report";
}


/** Work on a task: a new one is claimed by Scout if it's about pricing; Scout finishes what it holds. */
function onTask(name: string, id: string, isNew: boolean, turn: Turn): ModelResponse {
  if (isNew) {
    if (name === "Scout" && /pricing/i.test(turn.input)) {
      if (!turn.called("claimTask")) return calls(turn, [["claimTask", {}]]);
      return final("claimed");
    }
    if (!turn.called("pass")) return calls(turn, [["pass", {}]]);
    return final("pass");
  }
  if (name === "Scout") {
    if (!turn.called("moveTask")) return calls(turn, [["moveTask", {id, status: "done"}]]);
    return final("Done: Northwind Pro is $29 per user per month, Zephyr $24. Details in my notes.");
  }
  return final("Noted.");
}
