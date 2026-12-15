// Isolated Linux ControlPlane + Worker + Reviewer multi-role acceptance E2E.
// Requires a built repo, a real broker credential supplied through an explicit
// file path, and leaves production services untouched. This is never run by
// `npm run check` because it performs real model calls.
import assert from "node:assert/strict";
import net from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const nodeExecutable = path.resolve(process.env.PI_SUPERAGENT_NODE ?? process.execPath);
const gitExecutable = process.env.PI_SUPERAGENT_GIT ?? "git";
const authSource = path.resolve(process.env.PI_SUPERAGENT_REAL_AUTH_FILE ?? "");
const model = process.env.PI_SUPERAGENT_MODEL?.trim() || "qwen3.8-flash";
const proposalTimeoutMs = Number(process.env.PI_SUPERAGENT_PANEL_PROPOSAL_TIMEOUT_MS ?? 180_000);
const deliveryTimeoutMs = Number(process.env.PI_SUPERAGENT_PANEL_DELIVERY_TIMEOUT_MS ?? 720_000);
const runDir = path.resolve(process.argv[2] ?? `${path.join(tmpdir(), `pi-panel-linux-e2e-${Date.now()}`)}`);
const sourcePath = path.join(runDir, "source");
const projectsPath = path.join(runDir, "projects.yaml");
const controlHome = path.join(runDir, "control-home");
const workerHome = path.join(runDir, "worker-home");
const socketPath = path.join(runDir, "worker.sock");
const children = [];
let baseUrl = "";
let cookie = "";
let csrf = "";

const redact = (value) => String(value)
  .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
  .replace(/(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
  .slice(0, 1600);

function runGit(args, cwd) {
  return execFileSync(gitExecutable, args, {
    cwd, encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function start(name, executable, args, options) {
  const child = spawn(executable, args, { ...options, detached: true });
  let output = "";
  child.stdout.on("data", (c) => { output = `${output}${c}`.slice(-80_000); });
  child.stderr.on("data", (c) => { output = `${output}${c}`.slice(-80_000); });
  children.push({ name, child, output: () => output });
  return child;
}

function killGroups() {
  for (const { child } of children) {
    if (!child.pid) continue;
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* gone */ } }
  }
}

async function sleep(ms) { await new Promise((r) => setTimeout(r, ms)); }

async function request(method, pathname, payload) {
  const headers = { cookie, "x-superagent-protocol": "0.2" };
  if (!["GET", "HEAD"].includes(method)) {
    headers.origin = baseUrl;
    headers["x-csrf-token"] = csrf;
  }
  if (payload !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${baseUrl}${pathname}`, {
    method, headers, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { text }; }
  if (!response.ok) throw new Error(`${method} ${pathname} HTTP ${response.status}: ${redact(body?.message ?? body)}`);
  return body;
}

async function waitFor(check, description, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function main() {
  if (!authSource || !existsSync(authSource)) throw new Error("Set PI_SUPERAGENT_REAL_AUTH_FILE to the broker credential file.");
  mkdirSync(path.join(controlHome, "control", "agent"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(controlHome, "control", "agent", "auth.json"), readFileSync(authSource), { mode: 0o600 });

  mkdirSync(path.join(sourcePath, "src"), { recursive: true });
  mkdirSync(path.join(sourcePath, "test"), { recursive: true });
  writeFileSync(path.join(sourcePath, "package.json"), `${JSON.stringify({ name: "linux-panel-demo", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`);
  writeFileSync(path.join(sourcePath, "src", "calc.js"), "export function add(a, b) {\n  return a + b;\n}\n");
  writeFileSync(path.join(sourcePath, "test", "calc.test.js"), "import assert from 'node:assert/strict'; import { test } from 'node:test'; import { add } from '../src/calc.js'; test('add', () => assert.equal(add(2, 3), 5));\n");
  runGit(["init", "--initial-branch=main"], sourcePath);
  runGit(["config", "user.name", "Linux Panel E2E"], sourcePath);
  runGit(["config", "user.email", "panel-e2e@localhost"], sourcePath);
  runGit(["add", "."], sourcePath);
  runGit(["commit", "--no-verify", "-m", "fixture base"], sourcePath);

  mkdirSync(workerHome, { recursive: true });
  mkdirSync(path.join(workerHome, "agent"), { recursive: true });
  const panelPort = await freePort();
  const brokerPort = await freePort();
  const models = JSON.parse(readFileSync(path.join(productRoot, "deployment", "worker-models.json"), "utf8"));
  models.providers.upstream.baseUrl = `http://127.0.0.1:${brokerPort}/v1`;
  writeFileSync(path.join(workerHome, "agent", "models.json"), `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(path.join(workerHome, "agent", "settings.json"), readFileSync(path.join(productRoot, "deployment", "worker-settings.json"), "utf8"), { mode: 0o600 });
  writeFileSync(projectsPath, [
    "schemaVersion: \"0.1\"", "projects:", "- id: panel-demo", "  name: Linux Panel Demo",
    `  sourcePath: ${JSON.stringify(sourcePath)}`, "  policyVersion: linux-panel-e2e-v1",
    "  allowedRoots: [\"src\", \"test\"]", "  commands:", "  - id: node-test", "    label: Node tests",
    `    executable: ${JSON.stringify(nodeExecutable)}`, "    args: [\"--test\"]", "    timeoutMs: 300000",
    "  activeMinutes: 30", "  repairRounds: 2", "  tokenLimit: 200000", "",
  ].join("\n"), { mode: 0o600 });

  const env = {
    ...process.env,
    PATH: `${path.dirname(nodeExecutable)}:/usr/bin:/bin`,
    PI_SUPERAGENT_HOME: controlHome,
    PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: String(panelPort),
    PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
    PI_SUPERAGENT_WORKER_PIPE: socketPath,
    PI_SUPERAGENT_WORKER_SLOTS: "1",
    PI_SUPERAGENT_WORKER_HOME: workerHome,
    PI_SUPERAGENT_NODE: nodeExecutable,
    PI_SUPERAGENT_PI_CLI: process.env.PI_SUPERAGENT_PI_CLI ?? path.join(productRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
    PI_SUPERAGENT_GATE: process.env.PI_SUPERAGENT_GATE ?? path.join(productRoot, "apps/worker-agent/dist/boundary-gate.js"),
    PI_SUPERAGENT_ROOT: productRoot,
    PI_SUPERAGENT_MODEL: model,
    PI_SUPERAGENT_SIMULATED: "0",
    PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS: "300000",
    PI_SUPERAGENT_WORKER_PATH: process.env.PI_SUPERAGENT_WORKER_PATH ?? `${path.dirname(nodeExecutable)}:/usr/bin:/bin`,
    PI_SUPERAGENT_GIT: gitExecutable,
  };
  baseUrl = `http://127.0.0.1:${panelPort}`;

  start("worker", nodeExecutable, [
    path.join(productRoot, "apps/worker-agent/scripts/worker-host.mjs"),
    "--node", nodeExecutable,
    "--service", path.join(productRoot, "apps/worker-agent/dist/agent-service.js"),
    "--worker-home", workerHome,
    "--socket", socketPath,
  ], { cwd: workerHome, env, stdio: ["pipe", "pipe", "pipe"] });
  await waitFor(async () => existsSync(socketPath), "worker Unix socket", 30_000, 250);

  start("panel", nodeExecutable, [path.join(productRoot, "apps/server/dist/index.js")], {
    cwd: productRoot, env, stdio: ["ignore", "pipe", "pipe"],
  });
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
    return response?.ok === true;
  }, "Panel health", 40_000, 250);

  const secret = readFileSync(path.join(controlHome, "control", "panel", "bootstrap.secret"), "utf8").trim();
  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { origin: baseUrl, host: `127.0.0.1:${panelPort}`, "content-type": "application/json" },
    body: JSON.stringify({ secret }), signal: AbortSignal.timeout(15_000),
  });
  const loginText = await loginResponse.text();
  assert.equal(loginResponse.status, 200, redact(loginText));
  const login = JSON.parse(loginText);
  cookie = String(loginResponse.headers.get("set-cookie") ?? "").split(";")[0];
  csrf = login.csrf;

  const requestText = "In src/calc.js add an exported subtract(a, b) function that returns a - b for numeric inputs, following the existing add function style. In test/calc.test.js add node:test cases named 'subtract' covering positive, negative, and zero results. Change only src/calc.js and test/calc.test.js; do not touch deployment configuration.";
  const created = await request("POST", "/api/tasks", { projectId: "panel-demo", requestText });
  const ticketId = created.ticket.id;
  // The Router may answer with CLARIFY instead of a proposal when it finds a real ambiguity, and
  // that choice is model-dependent. Answering through the real clarify endpoint keeps the run
  // moving; the bound stops a Router that keeps asking from consuming the whole timeout.
  const clarifyAnswer = "Follow the existing add function exactly: no validation, no type checks, no JSDoc, no throwing. subtract simply returns a - b. Behaviour for non-numeric inputs is out of scope and needs no definition.";
  const maxClarifyRounds = Number(process.env.PI_SUPERAGENT_PANEL_MAX_CLARIFY_ROUNDS ?? 2);
  const clarifications = [];
  const awaiting = await waitFor(async () => {
    const detail = await request("GET", `/api/tasks/${encodeURIComponent(ticketId)}`);
    const state = detail.ticket.state;
    if (state === "AWAITING_CONFIRMATION") return detail;
    if (state === "NEEDS_CLARIFICATION") {
      const questions = detail.ticket.proposal?.ambiguities ?? [];
      if (clarifications.length >= maxClarifyRounds) {
        throw new Error(`Router still needs clarification after ${clarifications.length} answers: ${redact(questions.join(" | "))}`);
      }
      clarifications.push({ round: clarifications.length + 1, questions, answer: clarifyAnswer });
      await request("POST", `/api/tasks/${encodeURIComponent(ticketId)}/clarify`, { answer: clarifyAnswer });
      return null;
    }
    if (["FAILED", "CANCELLED"].includes(state)) throw new Error(`Task stopped early: ${state}: ${redact(detail.ticket.failureReason ?? "")}`);
    return null;
  }, "Router proposal awaiting confirmation", proposalTimeoutMs);
  const proposal = awaiting.ticket.proposal;
  assert.ok(proposal, "Router returned AWAITING_CONFIRMATION without a proposal");
  await request("POST", `/api/tasks/${encodeURIComponent(ticketId)}/approve`, proposal);

  const detail = await waitFor(async () => {
    const value = await request("GET", `/api/tasks/${encodeURIComponent(ticketId)}`);
    for (const action of value.pendingActions ?? []) {
      if (action.state === "PENDING") await request("POST", `/api/pending-actions/${encodeURIComponent(action.id)}`, { decision: "APPROVED" });
    }
    const state = value.ticket.state;
    if (state === "DELIVERED") return value;
    if (["FAILED", "CANCELLED", "BUDGET_EXHAUSTED"].includes(state)) {
      throw new Error(`Task reached ${state}: ${redact(value.ticket.failureReason ?? value.events?.at(-1)?.message ?? "")}`);
    }
    return null;
  }, "final DELIVERED state", deliveryTimeoutMs, 1_000);

  const workspacePath = detail.ticket.workspacePath;
  const calc = readFileSync(path.join(workspacePath, "src", "calc.js"), "utf8");
  const tests = readFileSync(path.join(workspacePath, "test", "calc.test.js"), "utf8");
  const candidateEvent = [...(detail.events ?? [])].reverse().find((x) => x.type === "candidate_commit")?.data ?? null;
  const checkRuns = detail.checkRuns ?? [];
  const review = detail.reviewReport ?? null;
  const usage = detail.usageRecords ?? [];
  const changed = JSON.stringify(detail.changedFiles ?? []);
  assert.match(calc, /export function subtract[\s\S]*a\s*-\s*b/);
  assert.match(tests, /test\(['"]subtract['"]/);
  assert.match(changed, /src\/calc\.js/);
  assert.match(changed, /test\/calc\.test\.js/);
  assert.equal(checkRuns.length === 1, true, `expected one CheckRun: ${JSON.stringify(checkRuns)}`);
  assert.equal(checkRuns[0].status, "PASS", `expected PASS CheckRun: ${JSON.stringify(checkRuns[0])}`);
  assert.equal(checkRuns[0].exitCode, 0, `expected exit 0: ${JSON.stringify(checkRuns[0])}`);
  assert.equal(review?.overall, "PASS", `Reviewer did not PASS: ${JSON.stringify(review)}`);
  assert.equal(usage.length > 0, true, "expected real usage records");
  assert.equal(usage.every((x) => x.simulated === false && x.total > 0), true, `usage not real: ${JSON.stringify(usage)}`);
  const audit = readFileSync(path.join(controlHome, "data", "model-usage.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const realAudit = audit.filter((x) => x.status === 200 && x.completed === true && x.simulated === false);
  assert.equal(realAudit.length > 0, true, "expected non-simulated broker audit");

  const summary = {
    schemaVersion: "0.1",
    test: "linux_real_control_plane_multi_role_e2e",
    status: "PASS",
    model,
    simulated: false,
    productionTouched: false,
    ticketId,
    state: detail.ticket.state,
    clarifyRounds: clarifications.length,
    clarifications,
    approvalHash: detail.ticket.approvalHash,
    contractHash: detail.ticket.contractHash,
    baseCommit: detail.ticket.baseCommit,
    finalHead: candidateEvent?.finalHead ?? null,
    finalTree: candidateEvent?.finalTree ?? null,
    changedFiles: detail.changedFiles ?? [],
    checkRuns: checkRuns.map((x) => ({ ...x, logPath: path.basename(x.logPath) })),
    review,
    evidence: (detail.evidence ?? []).map((x) => ({ ...x, path: path.basename(x.path) })),
    usage: usage.map((x) => ({ role: x.role, requestId: x.requestId, input: x.input, output: x.output, total: x.total, simulated: x.simulated })),
    totalTokens: usage.reduce((n, x) => n + x.total, 0),
    realBrokerRequests: realAudit.length,
    terminalEvents: (detail.events ?? []).slice(-10).map((x) => ({ type: x.type, level: x.level, message: x.message })),
    completedAt: new Date().toISOString(),
  };
  writeFileSync(path.join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(path.join(runDir, "model-usage.jsonl"), readFileSync(path.join(controlHome, "data", "model-usage.jsonl")), { mode: 0o600 });
  console.log(JSON.stringify(summary));
}

async function finish() {
  killGroups();
  await sleep(1500);
  for (const { child } of children) {
    if (child.pid && child.exitCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }
  }
}

process.on("uncaughtException", async (error) => { console.error("PANEL_E2E_UNCAUGHT", redact(error?.stack ?? error)); await finish(); process.exit(1); });
process.on("unhandledRejection", async (error) => { console.error("PANEL_E2E_REJECTED", redact(error?.stack ?? error ?? "unknown")); await finish(); process.exit(1); });

try { await main(); }
catch (error) {
  console.error("PANEL_E2E_FAIL", redact(error?.message ?? error));
  for (const item of children) console.error(`${item.name}: ${redact(item.output())}`);
  process.exitCode = 1;
} finally { await finish(); }
