import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "vitest";
import { GitHubInstallationTokenProvider, InstallationTokenError } from "./github-installation-token.js";

// A throwaway key written to a temp file. It is a test fixture, never a credential: it is not committed,
// not printed, and the provider under test only ever reads the path named by an environment variable.
// Path to the repository root, so the mint endpoint can be cross-checked against the acceptance tool rather
// than against this file's own assumptions.
const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "..");
const directory = mkdtempSync(join(tmpdir(), "superagent-installation-token-"));
const keyPath = join(directory, "app-key.pem");
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
writeFileSync(keyPath, privateKey, "utf8");
afterAll(() => rmSync(directory, { recursive: true, force: true }));

interface MintCall { authorization: string; path: string }

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PSA_TEST_APP_ID: "5958985",
    PSA_TEST_INSTALLATION_ID: "186644451",
    PSA_TEST_KEY_FILE: keyPath,
    ...overrides,
  } as NodeJS.ProcessEnv;
}

function provider(options: {
  now?: () => number;
  respond?: (call: MintCall) => { status: number; body: unknown };
  calls: MintCall[];
}): GitHubInstallationTokenProvider {
  return new GitHubInstallationTokenProvider({
    appIdEnv: "PSA_TEST_APP_ID",
    installationIdEnv: "PSA_TEST_INSTALLATION_ID",
    keyFileEnv: "PSA_TEST_KEY_FILE",
    env: env(),
    // exactOptionalPropertyTypes: an absent clock must stay absent rather than be passed as undefined.
    ...(options.now ? { now: options.now } : {}),
    fetchImpl: (async (input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const call: MintCall = {
        path: String(input),
        authorization: headers.get("authorization") ?? "",
      };
      options.calls.push(call);
      const outcome = options.respond?.(call) ?? {
        status: 201,
        body: { token: `ghs_${options.calls.length}`, expires_at: new Date(BASE + 3_600_000).toISOString() },
      };
      return new Response(JSON.stringify(outcome.body), {
        status: outcome.status,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });
}

const BASE = Date.parse("2026-11-30T00:00:00.000Z");

describe("GitHub App installation-token provider", () => {
  it("mints a token from the named App credentials and never from a value in the config", async () => {
    const calls: MintCall[] = [];
    const subject = provider({ calls, now: () => BASE });
    const token = await subject.token();

    assert.equal(token, "ghs_1");
    assert.equal(calls.length, 1);
    // This expectation is not allowed to be a copy of whatever the implementation does: the first version of
    // both files agreed on a path GitHub answers 404 for, and the test passed. The endpoint is therefore pinned
    // to the acceptance tool that has actually minted against this App in production, asserted below.
    assert.equal(calls[0]?.path, "https://api.github.com/app/installations/186644451/access_tokens");
    // The App JWT is three base64url segments; it is what authenticates the mint, never the token itself.
    assert.match(calls[0]?.authorization ?? "", /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("serves a cached token until GitHub's expiry is close, then re-mints", async () => {
    const calls: MintCall[] = [];
    let clock = BASE;
    const subject = provider({ calls, now: () => clock });

    assert.equal(await subject.token(), "ghs_1");
    clock = BASE + 3_000_000;          // ~50 minutes in, still more than two minutes of life left
    assert.equal(await subject.token(), "ghs_1");
    assert.equal(calls.length, 1, "a token with life remaining must not be re-minted on every request");

    clock = BASE + 3_590_000;          // inside the two minute refresh margin
    assert.equal(await subject.token(), "ghs_2");
    assert.equal(calls.length, 2, "an expiring credential has to be refreshed, not reused");
  });

  it("coalesces concurrent mints into one request", async () => {
    const calls: MintCall[] = [];
    const subject = provider({ calls, now: () => BASE });
    const [first, second] = await Promise.all([subject.token(), subject.token()]);

    assert.equal(first, second);
    assert.equal(calls.length, 1, "two callers must not consume two installation tokens");
  });

  it("targets the same endpoint as the acceptance minting tool that works against this App", async () => {
    const tool = readFileSync(join(repoRoot, "scripts", "m3-installation-token.mjs"), "utf8");
    const toolPath = /`\/(app\/installations|app-installations)\/\$\{[^}]*\}\/access_tokens`/.exec(tool)?.[1];
    assert.ok(toolPath, "the acceptance tool's mint path could not be read; the cross-check would be vacuous");

    const calls: MintCall[] = [];
    await provider({ calls, now: () => BASE }).token();
    assert.ok(calls[0]?.path.includes(`/${toolPath}/186644451/access_tokens`),
      "provider and acceptance tool must not drift apart on the mint endpoint");
  });

  it("refuses a configuration that carries values instead of environment variable names", () => {
    assert.throws(
      () => new GitHubInstallationTokenProvider({
        appIdEnv: "1234567890", installationIdEnv: "PSA_TEST_INSTALLATION_ID", keyFileEnv: "PSA_TEST_KEY_FILE",
      }),
      /must name an environment variable, not a value/,
    );
  });

  it("names the missing variables and never a secret when the environment is incomplete", async () => {
    const calls: MintCall[] = [];
    const subject = new GitHubInstallationTokenProvider({
      appIdEnv: "PSA_TEST_APP_ID",
      installationIdEnv: "PSA_TEST_INSTALLATION_ID",
      keyFileEnv: "PSA_TEST_KEY_FILE",
      env: { PSA_TEST_APP_ID: "5958985", PSA_TEST_INSTALLATION_ID: "", PSA_TEST_KEY_FILE: "" } as NodeJS.ProcessEnv,
      fetchImpl: (async () => { throw new Error("must not be reached"); }) as unknown as typeof fetch,
    });

    const error = await subject.token().then(() => null, (caught) => caught as Error);
    assert.ok(error instanceof InstallationTokenError);
    assert.match(error.message, /PSA_TEST_INSTALLATION_ID/);
    assert.match(error.message, /PSA_TEST_KEY_FILE/);
    assert.doesNotMatch(error.message, /5958985/, "a value must not be echoed back in an error");
    assert.equal(calls.length, 0);
  });

  it("reports a refusal by status only, with no response body and no token in the message", async () => {
    const calls: MintCall[] = [];
    const subject = provider({
      calls,
      now: () => BASE,
      respond: () => ({ status: 401, body: { message: "Bad credentials", documentation_url: "https://docs.github.com" } }),
    });

    const error = await subject.token().then(() => null, (caught) => caught as Error);
    assert.ok(error instanceof InstallationTokenError);
    assert.equal(error.kind, "rejected");
    assert.equal(error.message, "GitHub refused to mint an installation token (HTTP 401).");
    assert.doesNotMatch(error.message, /Bad credentials/);
  });

  it("treats an unreadable key path as a configuration failure, not a crash", async () => {
    const calls: MintCall[] = [];
    const subject = new GitHubInstallationTokenProvider({
      appIdEnv: "PSA_TEST_APP_ID",
      installationIdEnv: "PSA_TEST_INSTALLATION_ID",
      keyFileEnv: "PSA_TEST_KEY_FILE",
      env: env({ PSA_TEST_KEY_FILE: join(directory, "does-not-exist.pem") }),
      fetchImpl: (async (input: unknown, init?: RequestInit) => {
        calls.push({ path: String(input), authorization: String(new Headers(init?.headers).get("authorization")) });
        return new Response("{}", { status: 201 });
      }) as unknown as typeof fetch,
    });

    const error = await subject.token().then(() => null, (caught) => caught as Error);
    assert.ok(error instanceof InstallationTokenError);
    assert.equal(error.kind, "configuration");
    assert.match(error.message, /could not be read/);
    assert.doesNotMatch(error.message, /does-not-exist/, "the path itself stays out of the message");
  });
});
