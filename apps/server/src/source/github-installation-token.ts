import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * GitHub App installation-token provider for the long-running ControlPlane Source.
 *
 * The plane used to be handed one static token through an environment variable. GitHub installation tokens
 * expire in about an hour, so a plane started in the morning stops authenticating after lunch and every
 * stream fails, which is exactly what was measured on pi-prod-host on 2026-11-30: two streams reporting
 * "GitHub rejected the configured Source credential." while the Source still advertised itself as ready.
 *
 * This provider keeps the credential rule intact: configuration names environment variables and a file
 * path, never a value. The private key is read from the path at mint time, the JWT and the token are held
 * only in memory, and no log line, error message or artifact produced here contains either.
 */

export interface InstallationTokenOptions {
  /** Environment variable names, never values. */
  appIdEnv: string;
  installationIdEnv: string;
  keyFileEnv: string;
  apiBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface InstallationToken {
  token: string;
  /** Epoch milliseconds at which GitHub considers the token expired. */
  expiresAtMs: number;
}

const REFRESH_MARGIN_MS = 120_000;

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class InstallationTokenError extends Error {
  constructor(readonly kind: "configuration" | "transport" | "rejected", message: string) {
    super(message);
    this.name = "InstallationTokenError";
  }
}

export class GitHubInstallationTokenProvider {
  private cached: InstallationToken | null = null;
  private inflight: Promise<InstallationToken> | null = null;
  private readonly apiBaseUrl: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly appIdEnv: string;
  private readonly installationIdEnv: string;
  private readonly keyFileEnv: string;
  /** Count of successful mints, for the panel status view and tests. Never carries a token. */
  public mints = 0;

  constructor(options: InstallationTokenOptions) {
    this.appIdEnv = options.appIdEnv;
    this.installationIdEnv = options.installationIdEnv;
    this.keyFileEnv = options.keyFileEnv;
    for (const [field, value] of Object.entries({
      appIdEnv: options.appIdEnv, installationIdEnv: options.installationIdEnv, keyFileEnv: options.keyFileEnv,
    })) {
      if (!/^[A-Z][A-Z0-9_]{2,100}$/.test(value ?? "")) {
        throw new InstallationTokenError("configuration", `${field} must name an environment variable, not a value.`);
      }
    }
    this.apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  /** Signed RS256 JWT for the App itself. Kept private and never returned to a caller. */
  private buildJwt(appId: string, privateKeyPem: string): string {
    const issuedSeconds = Math.floor(this.now() / 1000);
    const header = base64Url(Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })));
    // iat sits a minute in the past: a clock running slightly behind GitHub's otherwise rejects the JWT.
    const claims = base64Url(Buffer.from(JSON.stringify({
      iat: issuedSeconds - 60, exp: issuedSeconds + 540, iss: appId,
    })));
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    signer.end();
    return `${header}.${claims}.${base64Url(signer.sign(privateKeyPem))}`;
  }

  async token(): Promise<string> {
    const cached = this.cached;
    if (cached && cached.expiresAtMs - this.now() > REFRESH_MARGIN_MS) return cached.token;
    const pending = this.inflight ?? (this.inflight = this.mint().finally(() => { this.inflight = null; }));
    const minted = await pending;
    return minted.token;
  }

  private async mint(): Promise<InstallationToken> {
    const appId = (this.env[this.appIdEnv] ?? "").trim();
    const installationId = (this.env[this.installationIdEnv] ?? "").trim();
    const keyFile = (this.env[this.keyFileEnv] ?? "").trim();
    const missing: string[] = [];
    if (!appId) missing.push(this.appIdEnv);
    if (!installationId) missing.push(this.installationIdEnv);
    if (!keyFile) missing.push(this.keyFileEnv);
    if (missing.length > 0) {
      throw new InstallationTokenError("configuration", `GitHub App credential environment is incomplete: ${missing.join(", ")}.`);
    }

    let privateKeyPem: string;
    try {
      privateKeyPem = readFileSync(keyFile, "utf8");
    } catch {
      // The path is operator-supplied and may name a file this process cannot see. Only the variable name is
      // reported: echoing the path could place a secret-bearing filename into a log.
      throw new InstallationTokenError("configuration", `The key file named by ${this.keyFileEnv} could not be read.`);
    }
    if (!privateKeyPem.includes("BEGIN")) {
      throw new InstallationTokenError("configuration", `The key file named by ${this.keyFileEnv} is not a PEM private key.`);
    }

    const jwt = this.buildJwt(appId, privateKeyPem);
    let response: Response;
    try {
      response = await this.fetchImpl(
        // The endpoint is the one the acceptance tooling has used successfully against this App since 2026-11-29.
        // An earlier draft of this file used GitHub's other spelling, /app-installations/, which answers 404 here;
        // the unit test passed because it asserted the same wrong path the code produced, which is the lesson
        // worth keeping: a test that mirrors the implementation proves nothing about the outside world.
        `${this.apiBaseUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
        {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${jwt}`,
            "x-github-api-version": "2022-11-28",
            "user-agent": "pi-superagent-control-plane",
            "content-type": "application/json",
          },
          body: "{}",
          redirect: "error",
        },
      );
    } catch {
      throw new InstallationTokenError("transport", "The installation-token request never received a response.");
    }
    if (!response.ok) {
      // Status only. GitHub's error bodies can echo request context, and a body has no business in a log.
      throw new InstallationTokenError("rejected", `GitHub refused to mint an installation token (HTTP ${response.status}).`);
    }
    const payload = await response.json().catch(() => null) as { token?: string; expires_at?: string } | null;
    const token = payload?.token?.trim() ?? "";
    const expiry = payload?.expires_at ? Date.parse(payload.expires_at) : Number.NaN;
    if (!token || !Number.isFinite(expiry)) {
      throw new InstallationTokenError("rejected", "GitHub returned an installation token without a usable expiry.");
    }
    this.mints += 1;
    this.cached = { token, expiresAtMs: expiry };
    return this.cached;
  }

}
