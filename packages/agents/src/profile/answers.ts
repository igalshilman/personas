// Answers to approval cards, typed in Slack: `allow <code>`, `always <code>`
// or `deny <code>`. The buttons on a card send the same choices.
export type Choice = "once" | "always" | "deny";

export function parseAnswer(text: string): {code: string; choice: Choice} | undefined {
  const match = /^\s*(allow|always|deny)\s+([0-9a-f]{6})\s*$/i.exec(text);
  if (!match) return undefined;
  const word = match[1]!.toLowerCase();
  return {
    code: match[2]!.toLowerCase(),
    choice: word === "allow" ? "once" : (word as "always" | "deny"),
  };
}
