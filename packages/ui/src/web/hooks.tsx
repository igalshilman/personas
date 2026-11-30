// The generic webhook on the user's page: the scope a delivery names, the keys
// that may sign one, and a form to add a key. A key pair made here stays in
// this page: only the public key goes to the server.
import {Copy, KeyRound, Plus, Trash2, Webhook} from "lucide-react";
import {useState, type ReactNode} from "react";
import {addHookKey, removeHookKey, type Settings} from "./store";

type Act = (key: string, run: () => Promise<unknown>, done: string) => Promise<void>;

export function WebhookSection({
  settings,
  busy,
  act,
  section,
}: {
  settings: Settings;
  busy?: string;
  act: Act;
  section: (props: {icon: typeof Webhook; title: string; hint?: string; children: ReactNode}) => ReactNode;
}) {
  const [adding, setAdding] = useState(false);
  const {scope, keys} = settings.hooks;
  const name = (id: string) => settings.personas.find((p) => p.id === id)?.name ?? id;
  return section({
    icon: Webhook,
    title: "Webhook",
    hint: "Any tool that signs with a key you add here can wake a persona, post to the lobby or open a task.",
    children: (
      <>
        <div className="state-list">
          <div className="state-row">
            <div>
              <small>Your scope: deliveries name it</small>
              <code>{scope}</code>
            </div>
            <CopyButton text={scope} />
          </div>
          {keys.map((k) => (
            <div className="state-row" key={k.id}>
              <div>
                <code>
                  {k.id} · {k.name}
                </code>
                <small>{k.to ? `Sends to ${k.to === "lobby" || k.to === "board" ? `the ${k.to}` : name(k.to)}` : "The sender picks where"}</small>
              </div>
              <button
                type="button"
                className="icon-button danger"
                title="Remove"
                disabled={busy === k.id}
                onClick={() => act(k.id, () => removeHookKey(k.id), `${k.name} can't send anymore`)}
              >
                <Trash2 />
              </button>
            </div>
          ))}
        </div>
        {adding ? (
          <NewKey settings={settings} act={act} onDone={() => setAdding(false)} />
        ) : (
          <button type="button" className="button small secondary" onClick={() => setAdding(true)}>
            <Plus /> Add a sender
          </button>
        )}
      </>
    ),
  });
}

function NewKey({settings, act, onDone}: {settings: Settings; act: Act; onDone: () => void}) {
  const [title, setTitle] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [to, setTo] = useState("");
  const [privateKey, setPrivateKey] = useState<string>();
  const [added, setAdded] = useState<string>();

  // Ed25519 in the browser: the private key is shown once, here, and never sent.
  const generate = async () => {
    const pair = (await crypto.subtle.generateKey({name: "Ed25519"}, true, ["sign", "verify"])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    setPublicKey(base64(raw));
    const lines = base64(pkcs8).match(/.{1,64}/g) ?? [];
    setPrivateKey(["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----"].join("\n"));
  };

  if (added) {
    const example = JSON.stringify(
      {scope: settings.hooks.scope, key: added, id: "<unique per delivery>", at: "<now, in ms>", source: "sentry", ...(to ? {} : {to: "chief"}), text: "…"},
      null,
      2,
    );
    return (
      <div className="new-task">
        <p>
          Sign the body exactly as sent, with Ed25519, and put the signature (base64url) in the <code>x-personas-signature</code> header:
        </p>
        <pre className="hook-example">{example}</pre>
        <div className="card-actions">
          <button type="button" className="button small primary" onClick={onDone}>
            Done
          </button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="new-task"
      onSubmit={(event) => {
        event.preventDefault();
        void act("new-key", async () => setAdded((await addHookKey({name: title.trim(), publicKey, ...(to ? {to} : {})})).id), `${title.trim()} can send now`);
      }}
    >
      <input autoFocus placeholder="Who sends? e.g. Sentry relay" value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} />
      <textarea placeholder="Its Ed25519 public key: PEM, or 32 bytes in base64" rows={3} value={publicKey} onChange={(e) => setPublicKey(e.target.value)} />
      {privateKey ? (
        <div className="hook-private">
          <p>
            <KeyRound /> The sender's private key. Copy it now: it's shown only once, and never leaves this page.
          </p>
          <pre>{privateKey}</pre>
          <CopyButton text={privateKey} />
        </div>
      ) : (
        <button type="button" className="button small ghost" onClick={() => void generate()}>
          <KeyRound /> Make a key pair here
        </button>
      )}
      <label className="task-assign">
        Sends to
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Where the sender says (Chief by default)</option>
          {settings.personas.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          <option value="lobby">The lobby</option>
          <option value="board">The board, as a new task</option>
        </select>
      </label>
      <div className="card-actions">
        <button type="button" className="button small secondary" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="button small primary" disabled={!title.trim() || !publicKey.trim()}>
          Add
        </button>
      </div>
    </form>
  );
}

function CopyButton({text}: {text: string}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="icon-button"
      title={copied ? "Copied" : "Copy"}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
    >
      <Copy />
    </button>
  );
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
