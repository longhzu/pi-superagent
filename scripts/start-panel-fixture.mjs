import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const panelPort = Number(process.env.PI_SUPERAGENT_PORT ?? 4317);
const brokerPort = Number(process.env.PI_SUPERAGENT_BROKER_PORT ?? 4318);
const fixture = mkdtempSync(path.join(root, ".panel-fixture-"));
const source = path.join(fixture, "demo-source");
mkdirSync(path.join(source, "src"), { recursive: true });
mkdirSync(path.join(source, "test"), { recursive: true });
writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: "superagent-panel-fixture", private: true, type: "module", scripts: { test: "node --test" } }, null, 2));
writeFileSync(path.join(source, "src", "calc.js"), "export function add(a, b) { return a + b; }\n");
writeFileSync(path.join(source, "test", "calc.test.js"), "import assert from 'node:assert/strict'; import { test } from 'node:test'; import { add } from '../src/calc.js'; test('add', () => assert.equal(add(2, 3), 5));\n");
execFileSync("git", ["init"], { cwd: source, stdio: "ignore" });
execFileSync("git", ["config", "user.name", "Panel Fixture"], { cwd: source });
execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
execFileSync("git", ["add", "."], { cwd: source });
execFileSync("git", ["commit", "-m", "fixture base"], { cwd: source, stdio: "ignore" });

const proposal = {
  goal: "Implement a small scoped calculator improvement", audience: "Local operators",
  includedScope: ["src", "test"], excludedScope: ["deployment", "remote writes"], allowedRoots: ["src", "test"], commandIds: ["node-test"],
  acceptance: [{ id: "A1", text: "The Node test suite passes", required: true }], risks: ["Fixture model output is simulated"],
  ambiguities: [], steps: ["Inspect the repository", "Implement the scoped change", "Run node --test"],
};
const upstream = createServer((request, response) => {
  if (request.method !== "POST") { response.writeHead(405).end(); return; }
  request.resume();
  request.on("end", () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(proposal) } }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const address = upstream.address();
const control = path.join(fixture, "var", "control");
mkdirSync(path.join(control, "agent"), { recursive: true });
writeFileSync(path.join(control, "agent", "auth.json"), JSON.stringify({ upstream: { type: "api_key", key: "panel-fixture-not-a-real-credential" } }), { mode: 0o600 });
const projectsPath = path.join(fixture, "projects.yaml");
writeFileSync(projectsPath, stringify({ schemaVersion: "0.1", projects: [{
  id: "panel-demo", name: "Panel Demo", sourcePath: source, policyVersion: "fixture-v1", allowedRoots: ["src", "test"],
  commands: [{ id: "node-test", label: "Node tests", executable: process.execPath, args: ["--test"], timeoutMs: 300000 }],
  activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
}] }));
const server = spawn(process.execPath, [path.join(root, "apps", "server", "dist", "index.js")], {
  cwd: root,
  env: {
    ...process.env,
    PI_SUPERAGENT_HOME: path.join(fixture, "var"), PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: String(panelPort), PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
    PI_SUPERAGENT_UPSTREAM_URL: `http://127.0.0.1:${address.port}/v1/chat/completions`, PI_SUPERAGENT_SIMULATED: "1",
    PI_SUPERAGENT_WORKER_HOME: path.join(fixture, "worker-home"),
  },
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
server.stdout.on("data", (chunk) => process.stdout.write(chunk));
server.stderr.on("data", (chunk) => process.stderr.write(chunk));
let ready = false;
for (let attempt = 0; attempt < 60; attempt += 1) {
  try { if ((await fetch(`http://127.0.0.1:${panelPort}/api/health`)).ok) { ready = true; break; } } catch { /* Retry startup. */ }
  await new Promise((resolve) => setTimeout(resolve, 250));
}
if (!ready) { server.kill(); upstream.close(); throw new Error("Fixture Panel did not start."); }
writeFileSync(path.join(root, ".panel-fixture-current"), fixture, "utf8");
console.log(`FIXTURE_READY http://127.0.0.1:${panelPort} fixture=${fixture}`);
const close = () => { server.kill(); upstream.close(); };
process.on("SIGINT", close);
process.on("SIGTERM", close);
server.on("exit", (code) => { if (code) process.exitCode = code; upstream.close(); });
