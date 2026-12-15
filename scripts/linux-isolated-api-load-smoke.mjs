#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const fixture = process.env.PI_SUPERAGENT_FIXTURE_DIR
  ?? readFileSync(path.join(root, ".panel-fixture-current"), "utf8").trim();
const baseUrl = process.env.PI_SUPERAGENT_PANEL_URL ?? "http://127.0.0.1:44337";
const secretPath = path.join(fixture, "var", "control", "panel", "bootstrap.secret");
const outputPath = process.env.PI_SUPERAGENT_SMOKE_OUTPUT
  ?? path.join(root, "verification", "reports", "evidence", "linux-isolated-api-load-smoke.json");
if (!existsSync(secretPath)) throw new Error("Isolated fixture bootstrap secret is missing.");
const secret = readFileSync(secretPath, "utf8").trim();
const samples = [];
const checks = [];
const startedAt = new Date().toISOString();

async function timed(name, method, pathname, options = {}) {
  const start = performance.now();
  const response = await fetch(`${baseUrl}${pathname}`, { method, ...options, signal: AbortSignal.timeout(10000) });
  const elapsedMs = performance.now() - start;
  samples.push({ name, status: response.status, elapsedMs: Number(elapsedMs.toFixed(2)) });
  return response;
}

const health = await timed("health", "GET", "/api/health");
assert.equal(health.status, 200);
checks.push("isolated Panel health returns 200");
const anonymous = await timed("anonymous_settings", "GET", "/api/settings");
assert.equal(anonymous.status, 401);
checks.push("unauthenticated API request is rejected");
const badOrigin = await timed("bad_origin_login", "POST", "/api/auth/login", {
  headers: { origin: "http://example.invalid", host: new URL(baseUrl).host, "content-type": "application/json" },
  body: JSON.stringify({ secret }),
});
assert.equal(badOrigin.status, 403);
checks.push("cross-origin login is rejected");
const login = await timed("login", "POST", "/api/auth/login", {
  headers: { origin: baseUrl, "content-type": "application/json" },
  body: JSON.stringify({ secret }),
});
assert.equal(login.status, 200);
const loginBody = await login.json();
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
assert.ok(cookie && loginBody.csrf);
checks.push("isolated fixture login succeeds without emitting the secret");

const paths = ["/api/settings", "/api/tasks", "/api/pending-actions", "/api/router"];
const concurrentRounds = Number(process.env.PI_SUPERAGENT_SMOKE_ROUNDS ?? 8);
for (let round = 0; round < concurrentRounds; round += 1) {
  const responses = await Promise.all(paths.map((pathname) =>
    timed(`read_${pathname.slice(5)}_${round + 1}`, "GET", pathname, { headers: { cookie } })));
  for (const response of responses) assert.equal(response.status, 200);
}
checks.push(`${concurrentRounds * paths.length} concurrent authenticated read requests returned 200`);
const logout = await timed("logout", "POST", "/api/auth/logout", {
  headers: {
    cookie, origin: baseUrl, "x-csrf-token": loginBody.csrf,
  },
});
assert.equal(logout.status, 200);
const afterLogout = await timed("post_logout_settings", "GET", "/api/settings", { headers: { cookie } });
assert.equal(afterLogout.status, 401);
checks.push("logout invalidates the session");

const sorted = samples.map((item) => item.elapsedMs).sort((a, b) => a - b);
const percentile = (fraction) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
const result = {
  schemaVersion: "0.1",
  test: "isolated_api_smoke_and_short_read_load",
  status: "PASS",
  realAiTask: false,
  realModelCalls: 0,
  productionTouched: false,
  baseUrl,
  fixturePath: fixture,
  startedAt,
  completedAt: new Date().toISOString(),
  rounds: concurrentRounds,
  requestCount: samples.length,
  latencyMs: { p50: Number(percentile(0.5).toFixed(2)), p95: Number(percentile(0.95).toFixed(2)), max: Number(sorted.at(-1).toFixed(2)) },
  checks,
  samples,
};
mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
writeFileSync(`${outputPath}.sha256`, `${createHash("sha256").update(readFileSync(outputPath)).digest("hex")}\n`, { mode: 0o600 });
console.log(JSON.stringify({ status: result.status, requestCount: result.requestCount, latencyMs: result.latencyMs, outputPath }));
