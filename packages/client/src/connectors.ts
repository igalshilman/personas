// The apps a persona can be granted, as the user's page and Support show them.
import type {AppKind, CredentialField} from "./profile.js";

export type ConnectorInfo = {
  name: string;
  does: string;
  /** Without one, it's sample data. With one saved, it's the real service. */
  credential?: {
    fields: CredentialField[];
    help: string;
    /** What a token is, by its prefix: shown next to it, never the token. */
    kinds?: Record<string, string>;
  };
  /** OAuth, when the UI server has an OAuth app for it. */
  oauth?: {authorize: string; token: string; scope: string};
};

/** What each connector is, for the user's page and for Support. */
export const CONNECTORS: Record<AppKind, ConnectorInfo> = {
  github: {
    name: "GitHub",
    does: "List and read issues; commenting and opening issues ask you first. Sample issues until you add a token; then your real repositories.",
    credential: {
      fields: [{key: "token", label: "Personal access token", secret: true}],
      help:
        "A fine-grained token from GitHub's Settings → Developer settings, with Issues read and write. " +
        "For an organization's repositories, make the organization its resource owner; an organization " +
        "owner may have to approve it. A classic token in an organization with SSO needs Configure SSO → Authorize.",
      kinds: {ghp_: "classic token", github_pat_: "fine-grained token", gho_: "OAuth token", ghu_: "GitHub App token"},
    },
    oauth: {
      authorize: "https://github.com/login/oauth/authorize",
      token: "https://github.com/login/oauth/access_token",
      scope: "repo",
    },
  },
  web: {name: "Web", does: "Search the web and read pages."},
};
