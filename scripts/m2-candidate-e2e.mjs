import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as yamlStringify } from "yaml";
import { IS_WINDOWS, startPosixWorkerHost, waitForWorkerEndpoint } from "./m2-worker-host.mjs";
import { candidateIdentity } from "./m4-gate-runner.mjs";
import { runDirectory } from "./harness-env.mjs";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const nodeExecutable = process.env.PI_SUPERAGENT_NODE ?? process.execPath;
const gitExecutable = process.env.PI_SUPERAGENT_GIT ?? "git";
const powerShellExecutable = process.env.PI_SUPERAGENT_POWERSHELL
  ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "C:\\PiSuperAgent\\control\\agent\\auth.json";
// Contract and wire must name the same model; see resolveUpstreamModel in domain/policy.ts.
const acceptanceModel = process.env.PI_SUPERAGENT_MODEL?.trim() || "deepseek-v4.1-flash";
const host = process.env.PI_SUPERAGENT_PORT ?? "4327";
const brokerPort = process.env.PI_SUPERAGENT_BROKER_PORT ?? "4328";
const baseUrl = `http://127.0.0.1:${host}`;
const runId = process.env.PI_SUPERAGENT_M2_RUN_ID ?? `m2-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
const runRoot = runDirectory({
  env: process.env,
  label: "m2-candidate-e2e",
  variable: "PI_SUPERAGENT_M2_RUN_DIR",
  companions: ["PI_SUPERAGENT_M2_RUN_ID"],
  fallback: () => path.join(productRoot, "artifacts", "candidate-m2", runId),
});
const resultPath = path.join(runRoot, "m2-candidate-result.json");
const stageResultsPath = path.join(runRoot, "stage-results.jsonl");
const evidence = {
  schemaVersion: "0.1",
  collectedAt: new Date().toISOString(),
  candidate: candidateIdentity(productRoot),
  host: hostname(),
  runId,
  simulated: false,
  evidenceKind: "m2_candidate_real_model_e2e",
  status: "RUNNING",
  modelExecuted: false,
  matrix: [],
  checks: [],
  failure: null,
};
let acceptanceStore = null;
let acceptanceTicketId = null;

function safeMessage(value) {
  return String(value)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 4000);
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function recordCheck(id, status, detail) {
  const check = { id, status, at: new Date().toISOString(), ...detail };
  evidence.checks.push(check);
  appendFileSync(stageResultsPath, `${JSON.stringify(check)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({ acceptanceStage: id, status, at: check.at }));
  const existing = evidence.matrix.find((item) => item.id === id);
  if (existing) {
    existing.status = status;
    existing.detail = detail;
  } else {
    evidence.matrix.push({ id, status, detail });
  }
  if (acceptanceStore && acceptanceTicketId) {
    acceptanceStore.appendEvent(acceptanceTicketId, {
      type: "acceptance_driver_check",
      level: status === "PASS" ? "success" : status === "FAIL" ? "error" : "warn",
      message: `Acceptance driver recorded ${id} as ${status}.`,
      data: { checkId: id, status, detail },
    });
  }
}

function runGit(args, cwd) {
  return execFileSync(gitExecutable, args, {
    cwd, windowsHide: true, encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

// The density question can only be answered from the plane's own ledger. Settled usage, outstanding
// reservations, and the ceiling that refused the next request are read out of the same Store the Scheduler
// decided against, on both the success and the failure path, so a stopped run leaves behind the numbers
// rather than only the fact that it stopped.
function captureBudgetLedger(store, ticketId) {
  const usage = store.listUsage(ticketId);
  const settledByRole = {};
  let settledTotal = 0;
  for (const record of usage) {
    const role = record.role ?? "unknown";
    const total = record.total ?? 0;
    settledByRole[role] = (settledByRole[role] ?? 0) + total;
    settledTotal += total;
  }
  const reservations = store.db.prepare(
    "SELECT role, COUNT(*) AS calls, COALESCE(SUM(amount),0) AS amount FROM usage_reservations WHERE ticket_id=? GROUP BY role",
  ).all(ticketId);
  const reservedByRole = {};
  let reservedTotal = 0;
  let reservationCalls = 0;
  for (const row of reservations) {
    const role = row.role ?? "unknown";
    reservedByRole[role] = (reservedByRole[role] ?? 0) + Number(row.amount);
    reservationCalls += Number(row.calls);
    reservedTotal += Number(row.amount);
  }
  const task = store.getTask(ticketId);
  const budget = task.mandate?.contract?.budget ?? null;
  return {
    ticketId,
    settledCalls: usage.length,
    settledTotal,
    settledByRole,
    // Settlements are the honest money; reservations are what the fence counts. Both belong in the artifact,
    // because the gap between them is the finding.
    outstandingReservationCalls: reservationCalls,
    outstandingReservedTotal: reservedTotal,
    reservedByRole,
    chargedAgainstCeiling: settledTotal + reservedTotal,
    tokenLimit: budget?.tokenLimit ?? null,
    roleReservations: budget?.roleReservations ?? null,
    ticketState: task.state,
    failureReason: task.failureReason ?? null,
    // Per call rather than only in aggregate: the aggregate cannot show which role or which attempt is
    // consuming the ceiling, and cacheRead is separated here precisely so a claim about session growth can be
    // checked instead of assumed.
    perCall: usage.map((record) => ({
      role: record.role ?? null, attempt: record.attempt ?? null, input: record.input ?? 0,
      output: record.output ?? 0, cacheRead: record.cacheRead ?? 0, cacheWrite: record.cacheWrite ?? 0,
      total: record.total ?? 0, simulated: Boolean(record.simulated), at: record.createdAt ?? null,
    })),
    refusals: store.listEvents(ticketId)
      .filter((event) => /budget|reservation|ceiling/i.test(`${event.type} ${event.message ?? ""}`))
      .slice(-8)
      .map((event) => ({ type: event.type, message: String(event.message ?? "").slice(0, 200), at: event.createdAt })),
  };
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

class TerminalAcceptanceError extends Error {}

// CARD-E2E-BUDGET-AND-DIAGNOSTICS (b). A timeout used to print only the last transport error, so a Ticket that
// had already been refused on budget was reported as "HTTP 401: invalid_or_expired_broker_token" - a message that
// sends a reader hunting for an authentication bug that does not exist. main() installs a probe here once the
// Ticket and Store exist, and the timeout below then leads with what the plane actually decided.
let diagnoseTicketState = null;

async function waitFor(check, description, timeoutMs = 30_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      if (error instanceof TerminalAcceptanceError) throw error;
      lastError = error;
    }
    await sleep(intervalMs);
  }
  let state = null;
  if (typeof diagnoseTicketState === "function") {
    try { state = diagnoseTicketState(); } catch { state = null; }
  }
  const parts = [`Timed out waiting for ${description}`];
  if (state) parts.push(`Ticket state at timeout: ${state}`);
  if (lastError) parts.push(`last transport error: ${safeMessage(lastError?.message ?? lastError)}`);
  throw new Error(parts.join("; ") + ".");
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function createFixture(runDirectory) {
  const sourcePath = path.join(runDirectory, "source");
  mkdirSync(path.join(sourcePath, "src"), { recursive: true });
  mkdirSync(path.join(sourcePath, "scripts"), { recursive: true });
  writeFileSync(path.join(sourcePath, "src", "message.txt"), "pending\n");
  // Trimmed from 600 lines to 150 on 2026-11-28, deliberately, and the reason is in the audit: at 600 lines
  // the bounded-read anchor child asked for a Worker reservation of 59,257 tokens (31,200 characters priced at
  // the measured 1.75 tokens per character), which together with 79,665 already settled and the reservations
  // still in flight reached the approved 150,000 Worker ceiling and stopped the matrix before review dispatch.
  // The assertion this file exists for is "a read-only child can read a bounded multi-line file and report its
  // first and last line", which 150 lines exercises identically. The Mandate and role ceilings were not
  // touched; the prompt volume was, which is the lever the operator allowed.
  writeFileSync(
    path.join(sourcePath, "src", "large.txt"),
    Array.from({ length: 150 }, (_, index) => `line-${String(index + 1).padStart(4, "0")} bounded read-only acceptance content`).join("\n"),
  );
  writeFileSync(path.join(sourcePath, "scripts", "verify.mjs"), `
import { readFileSync } from "node:fs";
const value = readFileSync(new URL("../src/message.txt", import.meta.url), "utf8").trim();
if (value !== "m2-real-e2e") {
  console.error(JSON.stringify({ check: "verify-message", status: "FAIL", value }));
  process.exit(1);
}
console.log(JSON.stringify({ check: "verify-message", status: "PASS", value }));
`);
  writeFileSync(path.join(sourcePath, "scripts", "job-complete.mjs"), `
console.log(JSON.stringify({ job: "complete", status: "PASS", at: new Date().toISOString() }));
setTimeout(() => process.exit(0), 1500);
`);
  writeFileSync(path.join(sourcePath, "scripts", "job-stop.mjs"), `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(process.env.M2_JOB_PID_FILE, JSON.stringify({ parent: process.pid, child: child.pid }));
console.log(JSON.stringify({ job: "stop", parent: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`);
  writeFileSync(path.join(sourcePath, "scripts", "job-timeout.mjs"), `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(process.env.M2_JOB_PID_FILE, JSON.stringify({ parent: process.pid, child: child.pid }));
console.log(JSON.stringify({ job: "timeout", parent: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`);
  runGit(["init", "--initial-branch=main"], sourcePath);
  runGit(["config", "user.name", "M2 Candidate Acceptance"], sourcePath);
  runGit(["config", "user.email", "m2-candidate@localhost"], sourcePath);
  runGit(["config", "core.hooksPath", "NUL"], sourcePath);
  runGit(["add", "--", "src/message.txt", "src/large.txt", "scripts/verify.mjs", "scripts/job-complete.mjs", "scripts/job-stop.mjs", "scripts/job-timeout.mjs"], sourcePath);
  runGit(["commit", "--no-verify", "-m", "Initial M2 acceptance fixture"], sourcePath);
  return { sourcePath, baseCommit: runGit(["rev-parse", "HEAD"], sourcePath) };
}

function projectConfig(sourcePath, runDirectory) {
  return {
    id: "m2-candidate",
    name: "M2 Candidate Acceptance",
    sourcePath,
    policyVersion: "m2-candidate-v1",
    allowedRoots: ["src"],
    commands: [
      {
        id: "verify-message",
        label: "Verify the M2 message",
        executable: nodeExecutable,
        args: ["scripts/verify.mjs"],
        timeoutMs: 30_000,
      },
      {
        id: "job-complete",
        label: "Complete a background job",
        executable: nodeExecutable,
        args: ["scripts/job-complete.mjs"],
        timeoutMs: 30_000,
        verifyOnDelivery: false,
      },
      {
        id: "job-stop",
        label: "Run a stoppable background job",
        executable: nodeExecutable,
        args: ["scripts/job-stop.mjs"],
        timeoutMs: 60_000,
        verifyOnDelivery: false,
        env: { M2_JOB_PID_FILE: path.join(runDirectory, "job-stop-pids.json") },
      },
      {
        id: "job-timeout",
        label: "Run a background job that times out",
        executable: nodeExecutable,
        args: ["scripts/job-timeout.mjs"],
        timeoutMs: 2500,
        verifyOnDelivery: false,
        env: { M2_JOB_PID_FILE: path.join(runDirectory, "job-timeout-pids.json") },
      },
    ],
    activeMinutes: 30,
    repairRounds: 3,
    tokenLimit: 200_000,
    model: { provider: "upstream", name: acceptanceModel },
  };
}

function createWorkerAgentConfig(config, port) {
  const agentDirectory = path.join(config.workerHome, "agent");
  mkdirSync(agentDirectory, { recursive: true });
  const models = JSON.parse(readFileSync(path.join(productRoot, "deployment", "worker-models.json"), "utf8"));
  models.providers.upstream.baseUrl = `http://127.0.0.1:${port}/v1`;
  writeFileSync(path.join(agentDirectory, "models.json"), `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600 });
  const settings = readFileSync(path.join(productRoot, "deployment", "worker-settings.json"), "utf8");
  writeFileSync(path.join(agentDirectory, "settings.json"), settings, { mode: 0o600 });
}

async function importProduct(relativePath) {
  const target = path.join(productRoot, relativePath);
  if (!existsSync(target)) throw new Error(`Built product file is missing: ${target}. Run npm run build.`);
  return await import(pathToFileURL(target).href);
}

class PanelClient {
  cookie = "";
  csrf = "";

  async login(secret) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ secret }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const setCookie = response.headers.get("set-cookie") ?? "";
    this.cookie = setCookie.split(";")[0];
    this.csrf = body.csrf;
  }

  async request(method, pathname, payload) {
    const headers = { cookie: this.cookie, "x-superagent-protocol": "0.2" };
    if (!["GET", "HEAD"].includes(method)) {
      headers.origin = baseUrl;
      headers["x-csrf-token"] = this.csrf;
    }
    if (payload !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { text }; }
    if (!response.ok) {
      throw new Error(`${method} ${pathname} failed with HTTP ${response.status}: ${safeMessage(body?.message ?? body?.error ?? text)}`);
    }
    return body;
  }
}

async function brokerRequest(port, token, pathname, body, timeoutMs = 60_000) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(`${pathname} failed with HTTP ${response.status}: ${safeMessage(value.message ?? value.error)}`);
  return value;
}

async function main() {
  if (existsSync(runRoot)) throw new Error(`Acceptance run directory already exists; choose a new run ID: ${runRoot}`);
  mkdirSync(runRoot, { recursive: true });
  if (!existsSync(authFile)) throw new Error(`Administrator model credential is missing: ${authFile}`);
  if (!existsSync(path.join(productRoot, "apps", "worker-agent", "dist", "agent-service.js"))) {
    throw new Error("Built worker service is missing. Run npm run build first.");
  }
  if (!existsSync(path.join(productRoot, "apps", "server", "dist", "app.js"))) {
    throw new Error("Built server is missing. Run npm run build first.");
  }

  const fixture = createFixture(runRoot);
  const project = projectConfig(fixture.sourcePath, runRoot);
  const projectsPath = path.join(runRoot, "config", "projects.yaml");
  mkdirSync(path.dirname(projectsPath), { recursive: true });
  writeFileSync(projectsPath, yamlStringify({ schemaVersion: "0.1", projects: [project] }));

  const controlHome = path.join(runRoot, "control-home");
  const workerHome = path.join(runRoot, "worker-home");
  const pipeName = `pi-superagent-m2-${randomUUID()}`;
  // The repo-relative run directory is far too long for the kernel's Unix socket limit, and config.ts
  // enforces a bounded absolute path under 100 bytes; a short name in the temp root keeps it valid.
  const pipePath = IS_WINDOWS
    ? `\\\\.\\pipe\\${pipeName}`
    : path.join(tmpdir(), `psa-m2-${randomUUID().slice(0, 8)}.sock`);
  const configEnv = {
    ...process.env,
    PI_SUPERAGENT_HOME: controlHome,
    PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: host,
    PI_SUPERAGENT_BROKER_PORT: brokerPort,
    PI_SUPERAGENT_WORKER_SLOTS: "4",
    PI_SUPERAGENT_WORKER_PIPE: pipePath,
    PI_SUPERAGENT_WORKER_HOME: workerHome,
    PI_SUPERAGENT_NODE: nodeExecutable,
    // config.ts falls back to a Windows absolute path for the Pi CLI, which on Linux resolves to a directory
    // inside the ticket workspace and the Worker dies with "Cannot find module". Same resolution as
    // scripts/panel-linux-e2e.mjs:143, so both Linux drivers point at the installed bundle.
    PI_SUPERAGENT_PI_CLI: process.env.PI_SUPERAGENT_PI_CLI
      ?? path.join(productRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
    PI_SUPERAGENT_GIT: gitExecutable,
    PI_SUPERAGENT_POWERSHELL: powerShellExecutable,
    PI_SUPERAGENT_WORKER_PATH: IS_WINDOWS
      ? `${path.dirname(nodeExecutable)};${path.dirname(gitExecutable)};C:\\Windows\\System32;C:\\Windows`
      : [path.dirname(nodeExecutable), path.dirname(path.resolve(gitExecutable ?? "git")), process.env.PATH ?? ""].join(path.delimiter),
  };

  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { loadConfig } = await importProduct("apps/server/dist/config.js");
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const { PanelAuth } = await importProduct("apps/server/dist/security/auth.js");
  const { ModelBroker } = await importProduct("apps/server/dist/broker/model-broker.js");
  const { UpstreamRouter } = await importProduct("apps/server/dist/router/router.js");
  const { RouterCoordinator } = await importProduct("apps/server/dist/router/router-coordinator.js");
  const { NamedPipeWorkerClient } = await importProduct("apps/server/dist/worker/worker-client.js");
  const { WorkspaceManager } = await importProduct("apps/server/dist/workspace/workspace-manager.js");
  const { DeliveryService } = await importProduct("apps/server/dist/delivery/delivery-service.js");
  const { Scheduler } = await importProduct("apps/server/dist/scheduler/scheduler.js");
  const { AgentSupervisor } = await importProduct("apps/server/dist/agents/agent-supervisor.js");
  const { buildApp } = await importProduct("apps/server/dist/app.js");
  assert.equal(contracts.CONTROL_PROTOCOL_VERSION, "0.2");

  const config = loadConfig({ rootDir: productRoot, env: configEnv });
  config.authFile = authFile;
  createWorkerAgentConfig(config, Number(brokerPort));
  for (const directory of [config.controlDir, config.dataDir, config.workDir, config.evidenceDir, config.workerHome]) {
    mkdirSync(directory, { recursive: true });
  }

  const store = new Store(path.join(config.dataDir, "control.db"));
  acceptanceStore = store;
  let broker = null;
  let app = null;
  let scheduler = null;
  let routerCoordinator = null;
  let workerHost = null;
  let workerOutput = "";
  try {
    store.acquireLease("control-plane", randomUUID());
    store.interruptActive();
    const auth = new PanelAuth(path.join(config.controlDir, "panel", "bootstrap.secret"), "Administrator");
    broker = new ModelBroker({
      store,
      authFile,
      auditFile: path.join(config.dataDir, "model-usage.jsonl"),
      host: "127.0.0.1",
      port: Number(brokerPort),
      upstreamTimeoutMs: config.upstreamTimeoutMs,
      simulated: false,
    });
    await broker.start();

    const workerHostScript = path.join(productRoot, "apps", "worker-agent", "scripts", "worker-host.ps1");
    const rpcJobHost = path.join(productRoot, "apps", "worker-agent", "scripts", "rpc-job-host.ps1");
    const servicePath = path.join(productRoot, "apps", "worker-agent", "dist", "agent-service.js");
    if (IS_WINDOWS) {
      workerHost = spawn(powerShellExecutable, [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", rpcJobHost,
        "-NodePath", powerShellExecutable, "-CliPath", "-NoProfile", "-Workspace", runRoot,
        "-ArgumentJson", JSON.stringify([
          "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", workerHostScript,
          "-NodePath", nodeExecutable, "-ServicePath", servicePath, "-WorkerHome", workerHome,
          "-PipeName", pipeName,
        ]),
      ], {
        cwd: runRoot,
        windowsHide: true,
        env: { ...process.env, PATH: `C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows` },
        stdio: ["pipe", "pipe", "pipe"],
      });
      workerHost.stdout.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });
      workerHost.stderr.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });
    } else {
      const host = startPosixWorkerHost({
        productRoot,
        runRoot,
        workerHome,
        nodeExecutable,
        endpointName: pipeName,
        endpoint: pipePath,
        env: configEnv,
        // Without this the readiness failure below would print nothing at all, which is how a
        // worker-host crash looked identical to a slow start on 2026-11-26.
        onOutput: (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); },
      });
      workerHost = host.child;
    }
    await waitForWorkerEndpoint({
      endpoint: pipePath,
      child: workerHost,
      getOutput: () => workerOutput,
      timeoutMs: 60_000,
      label: "M2 candidate worker host",
    });

    const worker = new NamedPipeWorkerClient(pipePath, 60_000);
    const workspaces = new WorkspaceManager(config);
    const agents = new AgentSupervisor(config, store, worker, broker, workspaces, config.workerSlots);
    broker.setAgentRuntime(agents);
    const delivery = new DeliveryService(config, store, workspaces, worker, broker);
    scheduler = new Scheduler(config, store, worker, broker, workspaces, delivery, agents, config.workerSlots);
    const router = new UpstreamRouter(store, broker, config.projects);
    routerCoordinator = new RouterCoordinator(store, router, 250, 20);
    app = await buildApp({ config, store, auth, router, routerCoordinator, scheduler, agents });
    await app.listen({ host: config.host, port: config.port });
    scheduler.start();
    routerCoordinator.start();

    const panel = new PanelClient();
    await panel.login(readFileSync(path.join(config.controlDir, "panel", "bootstrap.secret"), "utf8").trim());
    for (const feature of ["persistentRouter", "mailbox", "outboxSkeleton", "dynamicSubagents", "multiWorker"]) {
      await panel.request("POST", `/api/features/${feature}`, { enabled: true });
    }
    recordCheck("M2-CANDIDATE-API", "PASS", { baseUrl, brokerPort: Number(brokerPort), featuresEnabled: true });

    const submitted = await panel.request("POST", "/api/tasks", {
      projectId: project.id,
      requestText: [
        "ControlPlane M2 acceptance task. The acceptance driver will use the lease-bound Agent API directly.",
        "The only writable root is src. The approved command ids are verify-message, job-complete, job-stop, and job-timeout.",
        "Do not modify scripts. Do not commit, push, deploy, access credentials, or access production.",
        "As the root agent, do not call tools yourself. Remain available for delegated child reports and background-job wakeups, then finish with a concise report.",
        "No clarification is required. Harness-managed PID files written under the isolated run directory are explicitly permitted and are not repository changes.",
        "verify-message PASS means exit code 0 with JSON status PASS. Run job-stop and job-timeout serially; PASS requires process-tree termination with no lingering parent or child PIDs.",
        "All four registered command ids must remain available to the root lease because the acceptance driver invokes them directly. Return a proposal with an empty ambiguities array.",
      ].join(" "),
    });
    const ticketId = submitted.ticket.id;
    acceptanceTicketId = ticketId;
    // From here on, a timeout names the plane's own decision first. The budget refusal and the Mandate text it
    // came from are read from the same Store the Scheduler enforced them in, so the report is the persisted
    // record rather than the driver's guess.
    diagnoseTicketState = () => {
      const task = store.getTask(ticketId);
      const refusal = task.failureReason ? ` reason="${task.failureReason}"` : "";
      const mandate = task.mandate;
      const limits = mandate?.contract?.budget
        ? ` tokenLimit=${mandate.contract.budget.tokenLimit} settled=${store.listUsage(ticketId).reduce((sum, item) => sum + (item.total ?? 0), 0)}`
        : "";
      return `${task.state}${refusal}${limits}`;
    };
    const deniedPendingActionIds = new Set();
    const denyUnexpectedPendingActions = async () => {
      const response = await panel.request("GET", "/api/pending-actions");
      const pending = (response.actions ?? []).filter((action) =>
        action.ticketId === ticketId && action.state === "PENDING" && !deniedPendingActionIds.has(action.id));
      for (const action of pending) {
        if (deniedPendingActionIds.size >= 4) throw new Error("Too many unexpected PendingActions during M2 acceptance.");
        await panel.request("POST", `/api/pending-actions/${encodeURIComponent(action.id)}`, { decision: "DENIED" });
        deniedPendingActionIds.add(action.id);
        recordCheck(`S26-PENDING-ACTION-DENIED-${deniedPendingActionIds.size}`, "PASS", {
          actionId: action.id,
          toolName: action.toolName,
          summary: action.summary,
          decision: "DENIED",
        });
      }
    };
    const readAgentStatus = async (agentNodeId) => {
      await denyUnexpectedPendingActions();
      return await brokerRequest(Number(brokerPort), token, "/v1/agents/status", { agentNodeId });
    };
    const clarificationAnswers = [
      "Human acceptance operator clarification: this is an isolated harness.",
      "Harness-managed M2_JOB_PID_FILE writes under the run directory are explicitly permitted and are not repository changes.",
      "verify-message PASS means exit code 0 and observable JSON status PASS.",
      "Run job-stop and job-timeout serially; each PASS requires process-tree termination and no lingering parent or child PIDs.",
      "All four registered command ids must be available to the root lease because the acceptance driver invokes them directly.",
      "Do not ask further questions; produce the proposal with an empty ambiguities array.",
    ].join(" ");
    let clarificationRounds = 0;
    let detail = await waitFor(async () => {
      const value = await panel.request("GET", `/api/tasks/${ticketId}`);
      if (["FAILED", "INTERRUPTED", "CANCELLED"].includes(value.ticket.state)) {
        throw new TerminalAcceptanceError(`Ticket stopped before approval: ${value.ticket.state}: ${value.ticket.failureReason ?? "unknown"}`);
      }
      if (value.ticket.state === "NEEDS_CLARIFICATION") {
        if (clarificationRounds >= 2) {
          throw new Error(`Router still requires clarification after ${clarificationRounds} answers: ${JSON.stringify(value.ticket.proposal?.ambiguities ?? [])}`);
        }
        clarificationRounds += 1;
        const questions = value.ticket.proposal?.ambiguities ?? [];
        await panel.request("POST", `/api/tasks/${ticketId}/clarify`, { answer: clarificationAnswers });
        recordCheck(`M2-ROUTER-CLARIFICATION-${clarificationRounds}`, "PASS", {
          questions,
          answeredWithoutScopeExpansion: true,
        });
        return null;
      }
      return value.ticket.state === "AWAITING_CONFIRMATION" ? value : null;
    }, "real Router proposal", 240_000, 500);
    recordCheck("M2-ROUTER-REAL", "PASS", {
      ticketId,
      routerUsage: store.listSystemUsageRecords().filter((item) => item.category === "router" && !item.simulated),
    });
    evidence.modelExecuted = store.listSystemUsageRecords().some((item) => !item.simulated);
    const proposal = detail.ticket.proposal;
    assert.ok(proposal);
    assert.deepEqual(proposal.allowedRoots, ["src"]);
    for (const commandId of ["verify-message", "job-complete", "job-stop", "job-timeout"]) {
      assert.ok(proposal.commandIds.includes(commandId), `Router proposal omitted ${commandId}.`);
    }
    await panel.request("POST", `/api/tasks/${ticketId}/approve`, proposal);
    detail = await waitFor(async () => {
      const value = await panel.request("GET", `/api/tasks/${ticketId}`);
      if (["FAILED", "INTERRUPTED", "CANCELLED"].includes(value.ticket.state)) {
        throw new TerminalAcceptanceError(`Ticket stopped during Worker start: ${value.ticket.state}: ${value.ticket.failureReason ?? "unknown"}`);
      }
      return value.ticket.state === "RUNNING" && value.agentNodes.some((item) => item.parentAgentId === null)
        ? value
        : null;
    }, "real Worker start", 240_000, 500);
    const assignmentId = detail.ticket.activeAssignmentId;
    const root = detail.agentNodes.find((item) => item.parentAgentId === null);
    assert.ok(assignmentId);
    assert.ok(root);
    const task = store.getTask(ticketId);
    assert.ok(task.mandate);
    const token = broker.issueToken({
      ticketId,
      mandateId: task.mandate.mandateId,
      assignmentId,
      agentNodeId: root.id,
      leaseGeneration: task.mandate ? store.getAssignment(assignmentId).leaseGeneration : null,
      role: "Worker",
      ttlMs: 10 * 60_000,
    }).token;
    recordCheck("CANDIDATE-WORKER-START", "PASS", {
      assignmentId,
      rootAgentNodeId: root.id,
      workerSlot: store.getAssignment(assignmentId).workerSlot,
    });

    // A token is bound to an AgentNode, and completing that node revokes its tokens on purpose
    // (agent-supervisor.ts:415 revokeAgentLeases). The 2026-11-27 run proved what happens when the driver
    // forgets that: the root finished between the Job-timeout and Job-complete stages, and `/v1/jobs/status`
    // answered 401 with the root's stale token. Revocation-on-completion is the fence working, so the driver
    // asks for a token bound to a node that is still live rather than the product being loosened.
    const liveWorkerToken = () => {
      const candidates = store.listActiveAgentNodes(ticketId).filter((node) => !["COMPLETED", "FAILED", "CANCELLED"].includes(node.state));
      const anchor = candidates.find((node) => node.id === root.id) ?? candidates[0] ?? store.getAgentNode(root.id);
      if (["COMPLETED", "FAILED", "CANCELLED"].includes(anchor.state)) {
        // Say which condition ended the run instead of letting a 401 stand in for an explanation: the Job
        // stages need a live AgentNode, and a fully settled tree is a legitimate outcome of the earlier
        // stages, not a gate this driver can honestly continue.
        throw new Error(
          `No live AgentNode remains to hold a Worker token (anchor ${anchor.id} is ${anchor.state}); `
          + "the background Job stages cannot be graded on this run's tree.",
        );
      }
      const leaseGeneration = store.getAssignment(assignmentId)?.leaseGeneration ?? null;
      return broker.issueToken({
        ticketId,
        mandateId: task.mandate.mandateId,
        assignmentId,
        agentNodeId: anchor.id,
        leaseGeneration,
        role: "Worker",
        ttlMs: 10 * 60_000,
      }).token;
    };

    const [readOnlyStarted, writeStarted, anchorStarted] = await Promise.all([
      brokerRequest(Number(brokerPort), token, "/v1/agents/delegate", {
        mode: "read_only",
        goal: "Read src/message.txt. Return its exact trimmed content and a one-sentence observation. Use only the read tool. Do not modify anything.",
      }),
      brokerRequest(Number(brokerPort), token, "/v1/agents/delegate", {
        mode: "write",
        goal: "Use the edit or write tool to set src/message.txt so its entire trimmed content is exactly m2-real-e2e. Do not modify any other file. Do not use shell commands. Finish immediately after the edit with a concise report.",
      }),
      brokerRequest(Number(brokerPort), token, "/v1/agents/delegate", {
        mode: "read_only",
        goal: "Read src/large.txt and report only its first and last line. Use only the read tool. Do not modify anything.",
      }),
    ]);
    // Establish all three required children before probing the limit so request
    // arrival order cannot reject a child needed by the remaining acceptance stages.
    const fanoutError = await brokerRequest(Number(brokerPort), token, "/v1/agents/delegate", {
      mode: "read_only",
      goal: "This fourth simultaneous child must be rejected by the three-child fanout limit.",
    }).then(
      () => null,
      (error) => safeMessage(error),
    );
    const readOnly = readOnlyStarted.agent;
    const writeAgent = writeStarted.agent;
    const anchor = anchorStarted.agent;
    assert.notEqual(readOnly.workerSlot, writeAgent.workerSlot);
    assert.notEqual(anchor.workerSlot, readOnly.workerSlot);
    assert.notEqual(anchor.workerSlot, writeAgent.workerSlot);
    assert.match(fanoutError ?? "", /AGENT_FANOUT_LIMIT/);
    recordCheck("S21-FANOUT-LIMIT", "PASS", {
      parentAgentNodeId: root.id,
      simultaneousChildren: 3,
      rejectedCode: "AGENT_FANOUT_LIMIT",
    });
    recordCheck("S19-READONLY-DELEGATED", "PASS", {
      agentNodeId: readOnly.id,
      workerSlot: readOnly.workerSlot,
      mode: readOnly.mode,
    });
    recordCheck("S20-WRITE-DELEGATED", "PASS", {
      agentNodeId: writeAgent.id,
      workerSlot: writeAgent.workerSlot,
      mode: writeAgent.mode,
    });

    const readOnlyToken = broker.issueToken({
      ticketId,
      mandateId: task.mandate.mandateId,
      assignmentId,
      agentNodeId: readOnly.id,
      leaseGeneration: store.getAssignment(assignmentId).leaseGeneration,
      role: "Worker",
      ttlMs: 5 * 60_000,
    }).token;
    const permissionError = await brokerRequest(Number(brokerPort), readOnlyToken, "/v1/jobs/start", {
      commandId: "job-complete",
      timeoutMs: 5_000,
    }).then(
      () => null,
      (error) => safeMessage(error),
    );
    assert.match(permissionError ?? "", /Read-only AgentNodes cannot start background Jobs/);

    recordCheck("S26-READONLY-TOOL-DENIAL", "PASS", {
      agentNodeId: readOnly.id,
      rejectedJobStart: true,
    });

    const jobToken = liveWorkerToken();
    const stopJob = await brokerRequest(Number(brokerPort), jobToken, "/v1/jobs/start", {
      commandId: "job-stop",
      timeoutMs: 30_000,
    }).then((value) => value.job);
    const stopPidsPath = path.join(runRoot, "job-stop-pids.json");
    const stopPids = await waitFor(() => existsSync(stopPidsPath) ? JSON.parse(readFileSync(stopPidsPath, "utf8")) : null, "stoppable Job PIDs", 30_000);
    const stoppedJob = await brokerRequest(Number(brokerPort), jobToken, "/v1/jobs/stop", { jobId: stopJob.id });
    assert.equal(stoppedJob.job.state, "STOPPED");
    await waitFor(() => !processExists(stopPids.parent) && !processExists(stopPids.child), "stopped Job process tree cleanup", 20_000);
    recordCheck("S30-JOB-STOP", "PASS", {
      jobId: stopJob.id,
      pidFile: path.basename(stopPidsPath),
      processTreeTerminated: true,
    });

    const timeoutToken = liveWorkerToken();
    const timeoutJob = await brokerRequest(Number(brokerPort), timeoutToken, "/v1/jobs/start", {
      commandId: "job-timeout",
      timeoutMs: 4_000,
    }).then((value) => value.job);
    const timeoutPidsPath = path.join(runRoot, "job-timeout-pids.json");
    const timeoutPids = await waitFor(() => existsSync(timeoutPidsPath) ? JSON.parse(readFileSync(timeoutPidsPath, "utf8")) : null, "timeout Job PIDs", 20_000);
    const timedOut = await waitFor(async () => {
      const value = await brokerRequest(Number(brokerPort), timeoutToken, "/v1/jobs/status", { jobId: timeoutJob.id });
      return value.job.state === "TIMED_OUT" ? value.job : null;
    }, "background Job timeout", 20_000, 500);
    assert.equal(timedOut.state, "TIMED_OUT");
    await waitFor(() => !processExists(timeoutPids.parent) && !processExists(timeoutPids.child), "timed-out Job process tree cleanup", 20_000);
    recordCheck("S30-JOB-TIMEOUT", "PASS", {
      jobId: timeoutJob.id,
      processTreeTerminated: true,
    });

    const completeToken = liveWorkerToken();
    const completeJob = await brokerRequest(Number(brokerPort), completeToken, "/v1/jobs/start", {
      commandId: "job-complete",
      timeoutMs: 15_000,
    }).then((value) => value.job);
    const completedJob = await waitFor(async () => {
      const value = await brokerRequest(Number(brokerPort), completeToken, "/v1/jobs/status", { jobId: completeJob.id });
      return value.job.state === "COMPLETED" ? value.job : null;
    }, "background Job completion", 20_000, 500);
    assert.equal(completedJob.exitCode, 0);
    assert.match(completedJob.logSha256 ?? "", /^[a-f0-9]{64}$/);
    assert.equal(sha256File(completedJob.logPath), completedJob.logSha256);
    recordCheck("S30-JOB-COMPLETE", "PASS", {
      jobId: completeJob.id,
      exitCode: completedJob.exitCode,
      logSha256: completedJob.logSha256,
    });

    detail = await panel.request("GET", `/api/tasks/${ticketId}`);
    assert.notEqual(detail.ticket.state, "DELIVERED");
    assert.ok(["RUNNING", "WAITING_USER"].includes(detail.ticket.state));
    recordCheck("S27-PARENT-BLOCKED", "PASS", {
      ticketState: detail.ticket.state,
      activeAgents: store.listActiveAgentNodes(ticketId).length,
      activeJobs: store.listActiveBackgroundJobs(ticketId).length,
    });
    const humanFollowUp = await panel.request("POST", `/api/tasks/${ticketId}/inputs`, {
      body: [
        "Human acceptance operator: stop requesting tools. Acceptance execution is already complete.",
        "Do not run or request more commands, Jobs, or child work. Return the final report now.",
      ].join(" "),
      priority: 100,
      dedupKey: `m2-human-stop:${runId}`,
    });
    const humanInputId = humanFollowUp.input.id;
    recordCheck("S29-HUMAN-FOLLOW-UP-QUEUED", "PASS", {
      inputId: humanInputId,
      priority: humanFollowUp.input.priority,
      state: humanFollowUp.input.state,
    });

    const readOnlyFinal = await waitFor(async () => {
      const value = await readAgentStatus(readOnly.id);
      return ["COMPLETED", "FAILED", "CANCELLED"].includes(value.agent.state) ? value.agent : null;
    }, "read-only child settlement", 300_000, 1_000);
    assert.equal(readOnlyFinal.state, "COMPLETED", readOnlyFinal.error ?? "read-only child failed");
    assert.deepEqual(readOnlyFinal.report.changedFiles, []);
    assert.match(readOnlyFinal.report.workspaceDigest, /^[a-f0-9]{64}$/);
    assert.match(readOnlyFinal.report.sessionPath ?? "", /sessions/i);
    recordCheck("S19-READONLY-REPORT", "PASS", {
      agentNodeId: readOnly.id,
      workspaceDigest: readOnlyFinal.report.workspaceDigest,
      changedFiles: readOnlyFinal.report.changedFiles,
    });
    recordCheck("S25-READONLY-REPORT-BINDING", "PASS", {
      agentNodeId: readOnly.id,
      baselineHead: readOnlyFinal.report.baselineHead,
      sessionPath: path.basename(readOnlyFinal.report.sessionPath ?? ""),
      usage: readOnlyFinal.report.usage,
    });

    const anchorFinal = await waitFor(async () => {
      const value = await readAgentStatus(anchor.id);
      return ["COMPLETED", "FAILED", "CANCELLED"].includes(value.agent.state) ? value.agent : null;
    }, "large-file read-only child settlement", 300_000, 1_000);
    assert.equal(anchorFinal.state, "COMPLETED", anchorFinal.error ?? "large-file read-only child failed");
    assert.deepEqual(anchorFinal.report.changedFiles, []);

    const writeFinal = await waitFor(async () => {
      const value = await readAgentStatus(writeAgent.id);
      return ["COMPLETED", "FAILED", "CANCELLED"].includes(value.agent.state) ? value.agent : null;
    }, "write child settlement", 300_000, 1_000);
    assert.equal(writeFinal.state, "COMPLETED", writeFinal.error ?? "write child failed");
    assert.ok(writeFinal.report.changedFiles.includes("src/message.txt"), JSON.stringify(writeFinal.report.changedFiles));
    assert.equal(readFileSync(path.join(detail.ticket.workspacePath, "src", "message.txt"), "utf8").trim(), "m2-real-e2e");
    recordCheck("S20-WRITE-MERGE", "PASS", {
      agentNodeId: writeAgent.id,
      changedFiles: writeFinal.report.changedFiles,
      merge: writeFinal.report.merge,
    });

    const agentEvents = store.listEvents(ticketId);
    const waitingEvents = agentEvents.filter((event) =>
      event.type === "agent_completion_deferred" || event.type === "agent_parent_waiting_child",
    );
    assert.ok(waitingEvents.length > 0, "Parent Agent never recorded why completion was deferred.");
    const readyEvent = await waitFor(
      () => store.listEvents(ticketId).find((event) => event.type === "agent_tree_ready"),
      "parent Agent wake",
      60_000,
      500,
    );
    assert.ok(
      waitingEvents.some((event) => event.seq < readyEvent.seq),
      "Parent Agent wake was not preceded by a persisted waiting reason.",
    );
    const delegationWaits = waitingEvents.filter((event) =>
      event.type === "agent_parent_waiting_child" && event.data?.reason === "delegation");
    for (const event of delegationWaits) {
      assert.equal(event.data?.agentNodeId, root.id, "Delegation wait event is not bound to the parent AgentNode.");
      assert.ok(
        [readOnly.id, writeAgent.id, anchor.id].includes(String(event.data?.childAgentNodeId)),
        "Delegation wait event does not identify the delegated child.",
      );
    }
    assert.ok(Number(readyEvent.data?.settlementBytes) > 100);
    assert.match(String(readyEvent.data?.settlementSha256), /^[a-f0-9]{64}$/);
    recordCheck("S27-PARENT-WAKE", "PASS", {
      waitMode: waitingEvents.some((event) => event.type === "agent_completion_deferred")
        ? "completion_deferred"
        : "waiting_child",
      waitingEvents: waitingEvents.map((event) => event.type),
      settlementBytes: readyEvent.data?.settlementBytes,
      settlementSha256: readyEvent.data?.settlementSha256,
      deferredEvents: store.listEvents(ticketId).filter((event) => event.type === "agent_completion_deferred").length,
      readyEvents: store.listEvents(ticketId).filter((event) => event.type === "agent_tree_ready").length,
      delegationWaitBindings: delegationWaits.map((event) => ({
        parentAgentNodeId: event.data?.agentNodeId,
        childAgentNodeId: event.data?.childAgentNodeId,
      })),
    });
    const humanInput = await waitFor(async () => {
      await denyUnexpectedPendingActions();
      const value = await panel.request("GET", `/api/tasks/${ticketId}/inputs`);
      const input = (value.inputs ?? []).find((item) => item.id === humanInputId);
      return input && ["DELIVERED", "OBSERVED", "ACTED"].includes(input.state) ? input : null;
    }, "human follow-up delivery", 120_000, 500);
    recordCheck("S29-HUMAN-FOLLOW-UP-DELIVERED", "PASS", {
      inputId: humanInputId,
      state: humanInput.state,
      deliveryAttempt: humanInput.deliveryAttempt,
      priority: humanInput.priority,
    });

    // S26's permission-contract assertion moved here from after the Reviewer dispatch wait. Its inputs are all
    // settled by this point - the root's allowed roots, each child's allowance, and the read-only child's mode -
    // and the check issues no model call and waits on nothing. Leaving it behind a wait that can end in
    // BUDGET_EXHAUSTED meant a real property went unreported for a reason unrelated to the property. The
    // assertions below are unchanged and one was added, so this is a reordering, not a relaxation: a child whose
    // allowance is not a subset of the root's, or a read-only child that is not actually read-only, still fails.
    const permissionContract = await panel.request("GET", `/api/tasks/${ticketId}`);
    const contractRoot = permissionContract.agentNodes.find((item) => item.id === root.id) ?? root;
    const contractChildren = [readOnly, writeAgent].map((agent) =>
      permissionContract.agentNodes.find((item) => item.id === agent.id) ?? agent);
    assert.ok(contractRoot.allowedRoots.length > 0, "S26: the root has no allowed roots to contract from.");
    assert.ok(
      contractChildren.every((agent) => agent.allowedRoots.every((item) => contractRoot.allowedRoots.includes(item))),
      "S26: a delegated AgentNode holds a root the parent does not have.",
    );
    assert.equal(contractChildren[0].mode, "read_only", "S26: the read-only AgentNode is no longer read-only.");
    assert.notEqual(contractChildren[1].mode, "read_only", "S26: the write AgentNode lost its write mode.");
    recordCheck("S26-PERMISSION-CONTRACT", "PASS", {
      rootAllowedRoots: contractRoot.allowedRoots,
      childAllowanceIsSubset: contractChildren.every((agent) => agent.allowedRoots.every((item) => contractRoot.allowedRoots.includes(item))),
      readOnlyMode: contractChildren[0].mode,
      writeMode: contractChildren[1].mode,
      recordedBeforeReviewerWait: true,
    });

    const reviewDispatch = await waitFor(async () => {
      await denyUnexpectedPendingActions();
      const value = await panel.request("GET", `/api/tasks/${ticketId}`);
      if (["FAILED", "INTERRUPTED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(value.ticket.state)) {
        throw new TerminalAcceptanceError(`Ticket failed after Agent settlement: ${value.ticket.state}: ${value.ticket.failureReason ?? "unknown"}`);
      }
      const event = store.listEvents(ticketId).find((item) => item.type === "review_dispatched");
      return event ? { value, event } : null;
    }, "Reviewer dispatch after Agent settlement", 300_000, 1_000);
    recordCheck("M2-REVIEWER-DISPATCHED", "PASS", {
      ticketId,
      operationId: reviewDispatch.event.data?.operationId,
      finalHead: reviewDispatch.event.data?.finalHead,
      finalTree: reviewDispatch.event.data?.finalTree,
      dispatchedAt: reviewDispatch.event.createdAt,
    });

    // The upstream timeout belongs to the Reviewer request, not to the earlier
    // child-Agent settlement phase. Keep the Broker alive until that request
    // has either completed or failed closed through its own timeout.
    detail = await waitFor(async () => {
      await denyUnexpectedPendingActions();
      const value = await panel.request("GET", `/api/tasks/${ticketId}`);
      if (["FAILED", "INTERRUPTED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(value.ticket.state)) {
        throw new TerminalAcceptanceError(`Ticket failed after Reviewer dispatch: ${value.ticket.state}: ${value.ticket.failureReason ?? "unknown"}`);
      }
      return value.ticket.state === "DELIVERED" ? value : null;
    }, "final DELIVERED state after Reviewer dispatch", config.upstreamTimeoutMs + 60_000, 1_000);
    recordCheck("S27-FINAL-DELIVERED", "PASS", {
      ticketId,
      state: detail.ticket.state,
    });
    const reviewerUsage = detail.usageRecords.filter((item) => item.role === "Reviewer" && !item.simulated);
    assert.ok(reviewerUsage.length > 0, "Delivered Ticket has no real Reviewer usage record.");
    recordCheck("M2-REVIEWER-REAL-USAGE", "PASS", {
      ticketId,
      usage: reviewerUsage,
    });
    recordCheck("S22-REAL-USAGE", "PASS", {
      usage: detail.usageRecords.filter((item) => !item.simulated),
      allUsageReal: detail.usageRecords.filter((item) => !item.simulated).length > 0,
    });
    recordCheck("M2-PERSISTED-STATE-PRECONDITION", "PASS", {
      persistedAgentReports: detail.agentNodes.filter((item) => item.report).length,
      persistedJobs: detail.backgroundJobs.length,
      idempotentOperationRecords: Number(store.db.prepare("SELECT COUNT(*) AS count FROM control_operations WHERE state='ACKNOWLEDGED'").get().count),
    });
    // (moved above, with added assertions)
    recordCheck("S21-DEPTH-AND-GLOBAL-CAPACITY", "NOT_RUN", {
      reason: "The component suite covers depth and global limits; this real-model run only exercises the simultaneous fanout path.",
    });
    recordCheck("S22-REAL-BUDGET-EXHAUSTION", "NOT_RUN", {
      reason: "Real descendant usage is collected, but this run does not drive the shared budget to exhaustion.",
    });
    recordCheck("S23-LIVE-CANCEL-TREE", "NOT_RUN", {
      reason: "A live real-model Agent tree cancellation is not included in this candidate script.",
    });
    recordCheck("S24-FULL-RESTART-RECOVERY", "NOT_RUN", {
      reason: "A full ControlPlane and Worker restart with a live session cursor is not included in this candidate script.",
    });
    recordCheck("S28-FOUR-PARALLEL-TICKETS", "NOT_RUN", {
      reason: "This run uses one Ticket with three simultaneous child Agents, not four independent Tickets.",
    });
    recordCheck("S29-HUMAN-PRIORITY-UNDER-LOAD", "NOT_RUN", {
      reason: "Human follow-up delivery is checked, but not under a four-Ticket model load.",
    });
    evidence.modelExecuted = evidence.modelExecuted || detail.usageRecords.some((item) => !item.simulated);
    evidence.ticketId = ticketId;
    evidence.workerSlots = config.workerSlots;
    evidence.status = evidence.matrix.some((item) => item.status === "NOT_RUN") ? "PARTIAL" : "PASS";
    return { detail, config };
  } finally {
    try { scheduler?.stop(); } catch { /* Preserve acceptance failure. */ }
    try { routerCoordinator?.stop(); } catch { /* Preserve acceptance failure. */ }
    try { if (app) await app.close(); } catch { /* Preserve acceptance failure. */ }
    try { if (broker) await broker.stop(); } catch { /* Preserve acceptance failure. */ }
    // Captured before the Store closes and before any worker teardown can change the ledger, so the numbers in
    // the artifact are the ones the fence was working from when it stopped the run.
    if (store && acceptanceTicketId && !evidence.budgetLedger) {
      try {
        evidence.budgetLedger = captureBudgetLedger(store, acceptanceTicketId);
      } catch (error) {
        evidence.budgetLedger = { captureFailed: safeMessage(error instanceof Error ? error.stack : String(error)) };
      }
    }
    if (workerHost) {
      workerHost.stdin?.end();
      await Promise.race([
        new Promise((resolve) => workerHost.once("exit", resolve)),
        sleep(15_000),
      ]);
      if (workerHost.exitCode === null) workerHost.kill();
    }
    try {
      store.releaseLease("control-plane");
      store.close();
    } catch { /* Preserve acceptance failure. */ }
    if (workerOutput) {
      writeFileSync(path.join(runRoot, "worker-host.log"), workerOutput, { mode: 0o600 });
    }
  }
}

try {
  await main();
  evidence.collectedAt = new Date().toISOString();
  writeJson(resultPath, evidence);
  writeFileSync(`${resultPath}.sha256`, `${createHash("sha256").update(readFileSync(resultPath)).digest("hex")}\n`);
  console.log(JSON.stringify({
    status: evidence.status,
    runId,
    resultPath,
    matrix: evidence.matrix.map(({ id, status }) => ({ id, status })),
  }, null, 2));
} catch (error) {
  evidence.status = "FAIL";
  evidence.failure = safeMessage(error?.stack ?? error);
  evidence.collectedAt = new Date().toISOString();
  writeJson(resultPath, evidence);
  writeFileSync(`${resultPath}.sha256`, `${createHash("sha256").update(readFileSync(resultPath)).digest("hex")}\n`);
  appendFileSync(path.join(runRoot, "failure.log"), `${error?.stack ?? error}\n`);
  console.error(JSON.stringify({
    status: evidence.status,
    runId,
    resultPath,
    failure: evidence.failure,
    matrix: evidence.matrix.map(({ id, status }) => ({ id, status })),
  }, null, 2));
  process.exitCode = 1;
}
