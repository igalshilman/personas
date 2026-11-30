// The apps a persona can be granted, as the user's page and Support show them.
import type {AppKind, CredentialField} from "./profile.js";

export type ConnectorInfo = {
  name: string;
  does: string;
  /** Without one, it's sample data. With one saved, it's the real service. */
  credential?: {fields: CredentialField[]; help: string};
  /** OAuth, when the UI server has an OAuth app for it. */
  oauth?: {authorize: string; token: string; scope: string};
};

/** What each connector is, for the user's page and for Support. */
export const CONNECTORS: Record<AppKind, ConnectorInfo> = {
  inbox: {name: "Email", does: "Search and read email; sending asks you first."},
  calendar: {name: "Calendar", does: "Read events and find free slots; creating events asks you first."},
  slack: {name: "Slack", does: "Search channels and read threads; posting asks you first."},
  github: {
    name: "GitHub",
    does: "List and read issues; commenting and opening issues ask you first. Sample issues until you add a token; then your real repositories.",
    credential: {
      fields: [{key: "token", label: "Personal access token", secret: true}],
      help: "A fine-grained token with read and write access to issues, from GitHub's Settings → Developer settings.",
    },
    oauth: {
      authorize: "https://github.com/login/oauth/authorize",
      token: "https://github.com/login/oauth/access_token",
      scope: "repo",
    },
  },
  web: {name: "Web", does: "Search the web and read pages."},
};
