// Real isolated Panel fixture for browser acceptance. Unlike start-panel-fixture.mjs
// (which uses a simulated upstream), this launches the full real stack on isolated
// ports: real upstream credential (bytes copied, never logged), real upstream model,
// a real Worker host with a physically ASCII gate extension, and the real Fastify
// panel. Nothing is simulated. It stays alive until SIGINT/SIGTERM.
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";

let lastStage = "imports";
const stage = (name) => { lastStage = name; console.error(`stage:${name}`); };
process.on("exit", (code) => { console.error(`stage:exit code=${code} last=${lastStage}`); });
process.on("uncaughtException", (error) => { console.error("stage:uncaught", error); process.exit(1); });
process.on("unhandledRejection", (error) => { console.error("stage:unhandled", error); process.exit(1); });

// cpSync aborts the process on a non-ASCII source string (security-software hook),
// and Pi mojibakes non-ASCII paths. ESM resolves junctions to the real path, so
// prefer PI_SUPERAGENT_ROOT and fall back to a fresh ASCII junction when needed.
let root = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
if (!/^[\x20-\x7E]+$/.test(root)) {
  const asciiJunction = path.join(tmpdir(), `pi-panel-junction-${Date.now()}`);
  symlinkSync(root, asciiJunction, "junction");
  root = asciiJunction;
}
stage(`root=${root}`);
const panelPort = Number(process.env.PI_SUPERAGENT_PORT ?? 4333);
const brokerPort = Number(process.env.PI_SUPERAGENT_BROKER_PORT ?? 4334);
const realAuthFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "C:\\Users\\Administrator\\.pi\\agent\\auth.json";
const nodeExecutable = process.execPath;
const powerShellExecutable = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const upstreamTimeoutMs = process.env.PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS ?? "300000";
if (!existsSync(realAuthFile)) throw new Error(`Real credential file is missing: ${realAuthFile}`);

const fixture = mkdtempSync(path.join(tmpdir(), "pi-real-panel-"));
const source = path.join(fixture, "demo-source");
mkdirSync(path.join(source, "src"), { recursive: true });
mkdirSync(path.join(source, "test"), { recursive: true });
writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: "superagent-real-panel-fixture", private: true, type: "module", scripts: { test: "node --test" } }, null, 2));
writeFileSync(path.join(source, "src", "calc.js"), "export function add(a, b) { return a + b; }\n");
writeFileSync(path.join(source, "test", "calc.test.js"), "import assert from 'node:assert/strict'; import { test } from 'node:test'; import { add } from '../src/calc.js'; test('add', () => assert.equal(add(2, 3), 5));\n");
const git = (args) => execFileSync("git", args, { cwd: source, stdio: "ignore", env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } });
git(["init", "--initial-branch=main"]);
git(["config", "user.name", "Real Panel Fixture"]);
git(["config", "user.email", "real-panel@localhost"]);
git(["config", "core.hooksPath", "NUL"]);
git(["add", "."]);
git(["commit", "--no-verify", "-m", "fixture base"]);
const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
stage("git-done");

// Full-access acceptance needs a real, isolated remote and a local publish stub. The bare
// remote lives inside the fixture; the publish stub records its working directory so the
// acceptance run can prove the configured command actually ran inside the delivered workspace.
const fullAccessMode = process.env.PI_SUPERAGENT_FULL_ACCESS === "1";
let remotePath = null;
let publishMarker = null;
if (fullAccessMode) {
  remotePath = path.join(fixture, "remote.git");
  execFileSync("git", ["init", "--bare", remotePath], {
    stdio: "ignore", env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  git(["remote", "add", "origin", remotePath]);
  git(["push", "-u", "origin", "main"]);
  publishMarker = path.join(fixture, "publish-marker.txt");
  writeFileSync(path.join(fixture, "publish-stub.mjs"),
    'import { appendFileSync } from "node:fs";\nappendFileSync(process.argv[2], `${JSON.stringify({ at: new Date().toISOString(), cwd: process.cwd() })}\\n`);\n');
  stage("full-access-remote-done");
}

// Physically ASCII runtime for the gate Pi loads (Pi mojibakes non-ASCII paths).
const runtimeRoot = path.join(fixture, "ascii-runtime");
mkdirSync(runtimeRoot, { recursive: true });
cpSync(path.join(root, "apps", "worker-agent", "dist"), path.join(runtimeRoot, "apps", "worker-agent", "dist"), { recursive: true });
stage("copy-dist");
cpSync(path.join(root, "apps", "worker-agent", "scripts"), path.join(runtimeRoot, "apps", "worker-agent", "scripts"), { recursive: true });
stage("copy-scripts");
cpSync(path.join(root, "node_modules", "typebox"), path.join(runtimeRoot, "node_modules", "typebox"), { recursive: true });
stage("copy-typebox");
const contractsTarget = path.join(runtimeRoot, "node_modules", "@superagent", "contracts");
mkdirSync(contractsTarget, { recursive: true });
copyFileSync(path.join(root, "packages", "contracts", "package.json"), path.join(contractsTarget, "package.json"));
cpSync(path.join(root, "packages", "contracts", "dist"), path.join(contractsTarget, "dist"), { recursive: true });
stage("copy-contracts");
const piCliPath = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const gateExtensionPath = path.join(runtimeRoot, "apps", "worker-agent", "dist", "boundary-gate.js");
if (!existsSync(piCliPath)) throw new Error(`Pinned Pi CLI is missing: ${piCliPath}`);
if (!existsSync(gateExtensionPath)) throw new Error(`Staged ASCII gate is missing: ${gateExtensionPath}`);

const control = path.join(fixture, "var", "control");
mkdirSync(path.join(control, "agent"), { recursive: true });
// Copy real credential bytes only; never read or log the contents.
copyFileSync(realAuthFile, path.join(control, "agent", "auth.json"));
stage("auth-copied");

const projectsPath = path.join(fixture, "projects.yaml");
writeFileSync(projectsPath, stringify({ schemaVersion: "0.1", projects: [{
  id: "panel-demo", name: "Panel Demo", sourcePath: source, baseCommit, policyVersion: "real-panel-v1",
  allowedRoots: ["src", "test"],
  commands: [{ id: "node-test", label: "Node tests", executable: nodeExecutable, args: ["--test"], timeoutMs: 300000 }],
  activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
  ...(fullAccessMode ? {
    pushBranch: "full-access-acceptance",
    publishCommand: { executable: nodeExecutable, args: [path.join(fixture, "publish-stub.mjs"), publishMarker], timeoutMs: 60000 },
  } : {}),
}] }));
stage("projects-written");

const workerHome = path.join(fixture, "worker-home");
const agentDirectory = path.join(workerHome, "agent");
mkdirSync(agentDirectory, { recursive: true });
const models = JSON.parse(readFileSync(path.join(root, "deployment", "worker-models.json"), "utf8"));
models.providers.upstream.baseUrl = `http://127.0.0.1:${brokerPort}/v1`;
writeFileSync(path.join(agentDirectory, "models.json"), `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600 });
writeFileSync(path.join(agentDirectory, "settings.json"), readFileSync(path.join(root, "deployment", "worker-settings.json"), "utf8"), { mode: 0o600 });
stage("worker-home-ready");

const pipeName = `pi-real-panel-${Date.now()}`;
const pipePath = `\\\\.\\pipe\\${pipeName}`;
const workerHostScript = path.join(root, "apps", "worker-agent", "scripts", "worker-host.ps1");
const rpcJobHost = path.join(root, "apps", "worker-agent", "scripts", "rpc-job-host.ps1");
const servicePath = path.join(root, "apps", "worker-agent", "dist", "agent-service.js");
const workerHost = spawn(powerShellExecutable, [
  "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", rpcJobHost,
  "-NodePath", powerShellExecutable, "-CliPath", "-NoProfile", "-Workspace", fixture, "-ArgumentJson",
  JSON.stringify(["-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", workerHostScript,
    "-NodePath", nodeExecutable, "-ServicePath", servicePath, "-WorkerHome", workerHome, "-PipeName", pipeName]),
], {
  cwd: fixture, windowsHide: true,
  env: { ...process.env, PATH: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows" },
  stdio: ["pipe", "pipe", "pipe"],
});
stage("worker-host-spawned");
let workerOutput = "";
workerHost.stdout.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });
workerHost.stderr.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });

const server = spawn(nodeExecutable, [path.join(root, "apps", "server", "dist", "index.js")], {
  cwd: root,
  env: {
    ...process.env,
    PI_SUPERAGENT_HOME: path.join(fixture, "var"),
    PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: String(panelPort),
    PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
    PI_SUPERAGENT_WORKER_SLOTS: "2",
    PI_SUPERAGENT_WORKER_PIPE: pipePath,
    PI_SUPERAGENT_WORKER_HOME: workerHome,
    PI_SUPERAGENT_NODE: nodeExecutable,
    PI_SUPERAGENT_PI_CLI: piCliPath,
    PI_SUPERAGENT_GATE: gateExtensionPath,
    PI_SUPERAGENT_ROOT: root,
    PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS: String(upstreamTimeoutMs),
    PI_SUPERAGENT_SIMULATED: "0",
    PI_SUPERAGENT_WORKER_PATH: `${path.dirname(nodeExecutable)};C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows`,
  },
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
let serverOutput = "";
stage("server-spawned");
server.stdout.on("data", (chunk) => { serverOutput = `${serverOutput}${chunk}`.slice(-100_000); process.stdout.write(chunk); });
server.stderr.on("data", (chunk) => { serverOutput = `${serverOutput}${chunk}`.slice(-100_000); process.stderr.write(chunk); });

let ready = false;
for (let attempt = 0; attempt < 120; attempt += 1) {
  if (server.exitCode !== null) throw new Error(`Panel server exited code=${server.exitCode}: ${serverOutput.slice(-2000)}`);
  if (workerHost.exitCode !== null) throw new Error(`Worker host exited code=${workerHost.exitCode}: ${workerOutput.slice(-2000)}`);
  try { if ((await fetch(`http://127.0.0.1:${panelPort}/api/health`)).ok) { ready = true; break; } } catch { /* retry */ }
  await new Promise((resolve) => setTimeout(resolve, 250));
}
if (!ready) { server.kill(); workerHost.kill(); throw new Error("Real fixture Panel did not start."); }

const bootstrapFile = path.join(control, "panel", "bootstrap.secret");
const metadata = {
  fixture, baseUrl: `http://127.0.0.1:${panelPort}`, panelPort, brokerPort,
  bootstrapFile, projectsPath, source, baseCommit, workerHome, pipePath,
  simulated: false, realUpstream: true, startedAt: new Date().toISOString(),
  fullAccessMode, remotePath, publishMarker,
};
writeFileSync(path.join(fixture, "fixture.json"), `${JSON.stringify(metadata, null, 2)}\n`);
writeFileSync(path.join(root, ".real-panel-fixture-current"), fixture, "utf8");
console.log(`REAL_FIXTURE_READY ${metadata.baseUrl} fixture=${fixture} bootstrap=${bootstrapFile}`);

let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  try { server.kill(); } catch { /* already exited */ }
  try { workerHost.kill(); } catch { /* already exited */ }
};
process.on("SIGINT", close);
process.on("SIGTERM", close);
server.on("exit", (code) => { if (code) process.exitCode = code; close(); });
workerHost.on("exit", () => { writeFileSync(path.join(fixture, "worker-host.log"), workerOutput, { encoding: "utf8", mode: 0o600 }); });
