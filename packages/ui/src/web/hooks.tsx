// The generic webhook on the user's page: the API keys Support made, each to
// copy into a tool, or revoke. A key travels from the app to this page only.
import {Check, Copy, Trash2, Webhook} from "lucide-react";
import {useState, type ReactNode} from "react";
import {hookSecret, removeHookKey, type Settings} from "./store";

type Act = (key: string, run: () => Promise<unknown>, done: string) => Promise<void>;

export function WebhookSection({
  settings,
  busy,
  act,
  notify,
  section,
}: {
  settings: Settings;
  busy?: string;
  act: Act;
  notify: (text: string, error?: boolean) => void;
  section: (props: {icon: typeof Webhook; title: string; hint?: string; children: ReactNode}) => ReactNode;
}) {
  const [copied, setCopied] = useState<string>();
  const {keys, url} = settings.hooks;
  const name = (id: string) => settings.personas.find((p) => p.id === id)?.name ?? id;
  const where = (to?: string) =>
    !to ? "Each delivery says where; Chief by default" : to === "lobby" || to === "board" ? `Sends to the ${to}` : `Sends to ${name(to)}`;
  const copy = async (id: string) => {
    try {
      await navigator.clipboard.writeText(await hookSecret(id));
      setCopied(id);
    } catch (error) {
      notify(String((error as Error).message), true);
    }
  };
  return section({
    icon: Webhook,
    title: "Webhook",
    hint: "Ask Support for an API key, and any tool can wake a persona, post to the lobby or open a task.",
    children: (
      <>
        {keys.length === 0 ? (
          <p className="empty-copy">No keys yet. Try: “@support make a webhook key for Sentry, to Triage”.</p>
        ) : (
          <div className="state-list">
            {keys.map((k) => (
              <div className="state-row" key={k.id}>
                <div>
                  <code>{k.name}</code>
                  <small>{where(k.to)}</small>
                </div>
                <button type="button" className="icon-button" title={copied === k.id ? "Copied" : "Copy the key"} onClick={() => void copy(k.id)}>
                  {copied === k.id ? <Check /> : <Copy />}
                </button>
                <button
                  type="button"
                  className="icon-button danger"
                  title="Revoke"
                  disabled={busy === k.id}
                  onClick={() => act(k.id, () => removeHookKey(k.id), `${k.name} is revoked`)}
                >
                  <Trash2 />
                </button>
              </div>
            ))}
          </div>
        )}
        {keys.length > 0 && (
          <pre className="hook-example">
            {`curl ${url ?? "<webhook URL>"} \\
  -H "x-personas-key: <the key>" \\
  --json '{"to": "chief", "source": "sentry", "text": "Error rate up 4x"}'`}
          </pre>
        )}
      </>
    ),
  });
}
