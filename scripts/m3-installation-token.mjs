#!/usr/bin/env node
// Mint a repository-scoped GitHub App installation token for the M3 acceptance gates.
//
// The harness deliberately takes the NAME of an environment variable that already holds a token
// (PI_SUPERAGENT_M3_TOKEN_ENV) rather than a key, so the plane never learns a private key and a run
// cannot accidentally persist a credential. That leaves the minting itself outside the gate, which is what
// this file does: sign an RS256 JWT with node:crypto only (no new dependency), exchange it for an
// installation token scoped to the one test repository, and hand it to a child process through the
// environment. Nothing here prints a token, a key, or a JWT.
import { createSign, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";

const API = process.env.PI_SUPERAGENT_M3_API_BASE_URL ?? "https://api.github.com";

function b64url(buffer) {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function signedJwt({ appId, privateKeyPem }) {
  const issued = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // iat is set a minute in the past: GitHub rejects tokens minted on a clock that reads slightly ahead.
  const claims = b64url(JSON.stringify({ iat: issued - 60, exp: issued + 540, iss: String(appId) }));
  const signingInput = `${header}.${claims}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = b64url(signer.sign(privateKeyPem));
  return `${signingInput}.${signature}`;
}

/** One GitHub caller for the acceptance tools, so the "never log a response body" rule lives in one place. */
export async function github(pathname, { token, method = "GET", body } = {}) {
  const response = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* Not JSON: report the status, never the body. */ }
  // Bodies from GitHub can echo request payloads. Only the status and a short machine code are safe to log.
  const code = typeof json?.message === "string" ? json.message.slice(0, 120) : "";
  return { ok: response.ok, status: response.status, json, code };
}

export async function mintInstallationToken(env = process.env) {
  const appId = String(env.PSA_GH_APP_ID ?? "").trim();
  const installationId = String(env.PSA_GH_INSTALLATION_ID ?? "").trim();
  const keyFile = String(env.PSA_GH_KEY_FILE ?? "").trim();
  const repository = String(env.PI_SUPERAGENT_M3_REPO ?? "").trim();
  if (!/^\d+$/.test(appId)) throw new Error("PSA_GH_APP_ID must be the numeric GitHub App id.");
  if (!/^\d+$/.test(installationId)) throw new Error("PSA_GH_INSTALLATION_ID must be the numeric installation id.");
  if (!keyFile) throw new Error("PSA_GH_KEY_FILE must name the PEM path; its value is never read into a log.");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("PI_SUPERAGENT_M3_REPO must be owner/name.");
  const privateKeyPem = readFileSync(keyFile, "utf8");
  if (!privateKeyPem.includes("BEGIN")) throw new Error("PSA_GH_KEY_FILE does not hold a PEM key.");

  const jwt = signedJwt({ appId, privateKeyPem });
  const mint = await github(`/app/installations/${installationId}/access_tokens`, {
    token: jwt,
    method: "POST",
    // Repository-scoped on purpose: a token that could reach every installation of the App is a wider
    // blast radius than any acceptance gate needs.
    body: { repositories: [repository.split("/")[1]] },
  });
  const token = typeof mint.json?.token === "string" ? mint.json.token : "";
  if (!mint.ok || token.length < 20) {
    throw new Error(`installation token request failed: HTTP ${mint.status} ${mint.code}`.trim());
  }
  return { token, expiresAt: mint.json?.expires_at ?? null, repository };
}

if (process.argv[1] && process.argv[1].endsWith("m3-installation-token.mjs")) {
  // Standalone mode is a probe only: it proves the chain works and reports lengths, never values.
  const minted = await mintInstallationToken();
  console.log(JSON.stringify({
    probe: randomBytes(4).toString("hex"),
    ok: true,
    tokenLength: minted.token.length,
    expiresAt: minted.expiresAt,
    repository: minted.repository,
  }));
}
