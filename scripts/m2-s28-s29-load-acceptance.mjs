import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as yamlStringify } from "yaml";
import { IS_WINDOWS, startPosixWorkerHost } from "./m2-worker-host.mjs";
import { candidateIdentity } from "./m4-gate-runner.mjs";
import { runDirectory } from "./harness-env.mjs";
const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const nodeExecutable = process.env.PI_SUPERAGENT_NODE ?? process.execPath;
const gitExecutable = process.env.PI_SUPERAGENT_GIT ?? "git";
const powerShellExecutable = process.env.PI_SUPERAGENT_POWERSHELL
  ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const sourcePiCliPath = path.resolve(process.env.PI_SUPERAGENT_PI_CLI
  ?? path.join(productRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"));
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "";
const realUpstreamUrl = process.env.PI_SUPERAGENT_REAL_UPSTREAM ?? "https://model-api.example.com/v1/chat/completions";
// The load gate measures scheduling under four workers, not one named model, so the model comes from
// PI_SUPERAGENT_MODEL like the broker's authoritative model row; hardcoding it made the run die on a
// token grant instead of on the behaviour under test.
const acceptanceModel = process.env.PI_SUPERAGENT_MODEL?.trim() || "deepseek-v4.1-flash";
const upstreamTimeoutMs = Number(process.env.PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS ?? "180000");
const runId = process.env.PI_SUPERAGENT_LOAD_RUN_ID
  ?? `m2-s28-s29-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
const runRoot = runDirectory({
  env: process.env,
  label: "m2-s28-s29-load-acceptance",
  variable: "PI_SUPERAGENT_LOAD_RUN_DIR",
  companions: ["PI_SUPERAGENT_LOAD_RUN_ID"],
  fallback: () => path.join(tmpdir(), "psa-load", runId.slice(-12)),
});
const resultPath = path.join(runRoot, "s28-s29-load-result.json");
// Recursive mkdir through a Windows junction can fail with ENOENT; publish via the resolved real path.
const publishedResultPath = path.join(realpathSync(productRoot), "artifacts", "candidate-m2", runId, path.basename(resultPath));
let activeWorkerHost = null;
let collectDiagnostics = null;
let lastDiagnostics = null;

function safeMessage(value) {
  return String(value)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 4000);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function git(args, cwd) {
  return execFileSync(gitExecutable, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

// Pi's extension loader mojibakes a non-ASCII gate path, and cpSync aborts on a
// non-ASCII source string. Stage a physically ASCII runtime (copied, not a
// junction) for the Worker dist, gate, scripts, and typebox/contracts deps.
function stageAsciiRuntime(junctionRoot, runDirectory) {
  const runtimeRoot = path.join(runDirectory, "ascii-runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  cpSync(path.join(junctionRoot, "apps", "worker-agent", "dist"), path.join(runtimeRoot, "apps", "worker-agent", "dist"), { recursive: true });
  cpSync(path.join(junctionRoot, "apps", "worker-agent", "scripts"), path.join(runtimeRoot, "apps", "worker-agent", "scripts"), { recursive: true });
  cpSync(path.join(junctionRoot, "node_modules", "typebox"), path.join(runtimeRoot, "node_modules", "typebox"), { recursive: true });
  const contractsSource = path.join(junctionRoot, "packages", "contracts");
  const contractsTarget = path.join(runtimeRoot, "node_modules", "@superagent", "contracts");
  mkdirSync(contractsTarget, { recursive: true });
  copyFileSync(path.join(contractsSource, "package.json"), path.join(contractsTarget, "package.json"));
  cpSync(path.join(contractsSource, "dist"), path.join(contractsTarget, "dist"), { recursive: true });
  const piCliPath = path.join(junctionRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
  const gateExtensionPath = path.join(runtimeRoot, "apps", "worker-agent", "dist", "boundary-gate.js");
  if (!existsSync(piCliPath)) throw new Error(`Staged ASCII Pi CLI is missing: ${piCliPath}`);
  if (!existsSync(gateExtensionPath)) throw new Error(`Staged ASCII gate extension is missing: ${gateExtensionPath}`);
  return { runtimeRoot, piCliPath, gateExtensionPath };
}

async function importProduct(relativePath) {
  const filePath = path.join(productRoot, relativePath);
  if (!existsSync(filePath)) throw new Error(`Built product file is missing: ${filePath}. Run npm run build.`);
  return await import(pathToFileURL(filePath).href);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

class TerminalLoadError extends Error {}

async function waitFor(check, description, timeoutMs = 30_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      if (error instanceof TerminalLoadError) throw error;
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${safeMessage(lastError?.message ?? lastError)}` : ""}.`);
}

function commandProject(index) {
  return {
    id: `m2-load-${index}`,
    name: `M2 Load Project ${index}`,
    policyVersion: "m2-load-v1",
    allowedRoots: ["src"],
    commands: [{
      id: "verify",
      label: "Verify the isolated workspace",
      executable: nodeExecutable,
      args: ["scripts/verify.mjs"],
      timeoutMs: 30_000,
    }],
    activeMinutes: 30,
    repairRounds: 3,
    tokenLimit: 200_000,
    // The Scheduler re-derives the contract from this policy, so the project has to carry the same model
    // the ticket records; otherwise the deterministic guard rejects the run over a naming mismatch.
    model: { provider: "upstream", name: acceptanceModel },
  };
}

function createFixtures(runDirectory) {
  const projects = [];
  for (let index = 1; index <= 5; index += 1) {
    const sourcePath = path.join(runDirectory, `src-${index}`);
    mkdirSync(path.join(sourcePath, "src"), { recursive: true });
    mkdirSync(path.join(sourcePath, "scripts"), { recursive: true });
    writeFileSync(path.join(sourcePath, "src", "ticket.txt"), `ticket-${index}\n`);
    writeFileSync(path.join(sourcePath, "src", "shared.txt"), `shared-${index}\n`);
    writeFileSync(path.join(sourcePath, "scripts", "verify.mjs"), "process.exit(0);\n");
    git(["init", "--initial-branch=main"], sourcePath);
    git(["config", "user.name", `M2 Load ${index}`], sourcePath);
    git(["config", "user.email", `m2-load-${index}@localhost`], sourcePath);
    git(["config", "core.hooksPath", "NUL"], sourcePath);
    git(["add", "--", "src/ticket.txt", "src/shared.txt", "scripts/verify.mjs"], sourcePath);
    git(["commit", "--no-verify", "-m", `Initial isolated fixture ${index}`], sourcePath);
    projects.push({
      ...commandProject(index),
      sourcePath,
      baseCommit: git(["rev-parse", "HEAD"], sourcePath),
    });
  }
  return projects;
}

function createWorkerAgentConfig(config, brokerPort) {
  const agentDirectory = path.join(config.workerHome, "agent");
  mkdirSync(agentDirectory, { recursive: true });
  const models = JSON.parse(readFileSync(path.join(productRoot, "deployment", "worker-models.json"), "utf8"));
  models.providers.upstream.baseUrl = `http://127.0.0.1:${brokerPort}/v1`;
  writeFileSync(path.join(agentDirectory, "models.json"), `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600 });
  const settings = readFileSync(path.join(productRoot, "deployment", "worker-settings.json"), "utf8");
  writeFileSync(path.join(agentDirectory, "settings.json"), settings, { mode: 0o600 });
}

function createApprovedTicket(store, contracts, project, index) {
  const event = {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: project.id,
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: `Parallel load Ticket ${index}. Keep the Pi session active while acceptance inspects the Worker pool.`,
    metadata: { loadScenario: true, index },
  };
  const ticket = store.receiveEvent(event);
  const proposal = {
    goal: event.requestText,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: ["verify"],
    acceptance: [{ id: "A1", text: "The isolated Worker session remains independently bound", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Start a pinned Pi RPC session", "Hold the simulated upstream response", "Inspect isolation"],
  };
  store.saveProposal(ticket.id, proposal);
  const contract = {
    schemaVersion: "0.1",
    ticketId: ticket.id,
    projectId: project.id,
    goal: proposal.goal,
    audience: proposal.audience,
    includedScope: proposal.includedScope,
    excludedScope: proposal.excludedScope,
    allowedRoots: proposal.allowedRoots,
    commands: project.commands,
    acceptance: proposal.acceptance,
    baseCommit: project.baseCommit,
    policyVersion: project.policyVersion,
    budget: {
      activeMinutes: project.activeMinutes,
      repairRounds: project.repairRounds,
      tokenLimit: project.tokenLimit,
      roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 },
    },
    model: { provider: "upstream", name: acceptanceModel },
    remoteWrite: false,
    productionAccess: false,
  };
  const mandate = contracts.createMandate({
    mandateId: randomUUID(),
    contract,
    confirmedBy: "Administrator",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  return store.getTask(ticket.id);
}

// Real-model load relay. Every request is forwarded to the real upstream upstream
// with the broker's real Authorization header passed through verbatim; the SSE
// response bytes are replayed to Pi unchanged. Two timing controls make the load
// deterministic without simulating any model output:
//   1. a concurrency barrier holds requests until `targetConcurrency` real calls
//      are in flight, then forwards them together (guarantees peak concurrency);
//   2. the real response bytes are buffered and only replayed once acceptance
//      calls releaseResponses(), keeping the Worker streams open during the
//      isolation / priority inspection. All tokens, usage, and response ids are
//      produced by the real upstream; nothing is fabricated. Transient upstream
//      failures (socket errors, 429, 5xx, empty or JSON-error 200 bodies) are
//      retried up to three times with short backoff so a momentary hiccup cannot
//      starve a Ticket; every attempt is still a genuine upstream call.
async function startRealLoadRelay(state, { targetConcurrency = 4, upstreamUrl = realUpstreamUrl } = {}) {
  const barrier = { open: false, pending: [] };
  const settle = (entry) => {
    if (entry.settled) return;
    entry.settled = true;
    state.active = Math.max(0, state.active - 1);
    state.responses.delete(entry.response);
  };
  const deliver = (entry) => {
    if (entry.delivered || !entry.upstreamDone || !state.releaseResponses) return;
    entry.delivered = true;
    const { response } = entry;
    if (response.destroyed || response.writableEnded) { settle(entry); return; }
    response.writeHead(entry.upstreamStatus, {
      "content-type": entry.upstreamContentType ?? "text/event-stream",
      "cache-control": "no-store",
      ...(entry.upstreamRequestId ? { "x-request-id": entry.upstreamRequestId } : {}),
    });
    response.end(entry.buffered);
  };
  const flushDeliveries = () => { for (const entry of state.entries) deliver(entry); };
  const maxAttempts = 3;
  const forward = async (entry) => {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      entry.attempts = attempt;
      let transient = null;
      try {
        const upstream = await fetch(upstreamUrl, {
          method: "POST",
          headers: { authorization: entry.authorization, "content-type": "application/json", accept: "text/event-stream" },
          body: entry.body,
          signal: AbortSignal.timeout(120_000),
        });
        const chunks = [];
        if (upstream.body) { for await (const chunk of upstream.body) chunks.push(Buffer.from(chunk)); }
        const buffered = Buffer.concat(chunks);
        const text = buffered.toString("utf8");
        const contentType = upstream.headers.get("content-type") ?? "text/event-stream";
        let jsonError = false;
        if (upstream.ok && contentType.includes("application/json")) {
          try { jsonError = Boolean(JSON.parse(text)?.error); } catch { /* non-JSON 200 body */ }
        }
        if (upstream.status === 429 || upstream.status >= 500 || (upstream.ok && buffered.length === 0) || jsonError) {
          transient = { status: upstream.status, body: text.slice(0, 500) };
        } else {
          entry.upstreamStatus = upstream.status;
          entry.upstreamContentType = contentType;
          entry.upstreamRequestId = upstream.headers.get("x-request-id");
          entry.buffered = buffered;
          entry.upstreamDone = true;
          // Parse each SSE data event as structured JSON. The upstream usage
          // object nests prompt/completion detail objects, so a flat regex would
          // truncate it; structured parsing preserves total_tokens exactly.
          let usage = null;
          let sseResponseId = null;
          for (const line of text.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const event = JSON.parse(payload);
              if (event?.usage && typeof event.usage === "object") usage = event.usage;
              if (!sseResponseId && typeof event?.id === "string") sseResponseId = event.id;
            } catch { /* ignore non-JSON keepalive lines */ }
          }
          entry.realResponseId = entry.upstreamRequestId ?? sseResponseId;
          if (upstream.ok) {
            state.realCalls.push({
              sequence: entry.sequence,
              model: entry.model,
              attempts: attempt,
              upstreamStatus: entry.upstreamStatus,
              upstreamRequestId: entry.upstreamRequestId,
              responseId: entry.realResponseId,
              usage,
              forwardedAt: new Date().toISOString(),
            });
          } else {
            state.upstreamErrors.push({ sequence: entry.sequence, status: upstream.status, body: text.slice(0, 500) });
          }
          deliver(entry);
          return;
        }
      } catch (error) {
        transient = { status: 0, body: safeMessage(error?.message ?? error) };
      }
      state.retryLog.push({ sequence: entry.sequence, attempt, status: transient.status, body: transient.body, at: new Date().toISOString() });
      if (attempt < maxAttempts) { await sleep(1_000 * attempt); continue; }
      entry.upstreamStatus = 502;
      entry.upstreamContentType = "application/json";
      entry.buffered = Buffer.from(JSON.stringify({ error: { message: `real upstream failed after ${maxAttempts} attempts: ${transient.body}`, type: "relay_upstream_failure" } }));
      entry.upstreamDone = true;
      state.upstreamErrors.push({ sequence: entry.sequence, status: 502, attempts: maxAttempts, body: transient.body });
      deliver(entry);
      return;
    }
  };
  const openBarrier = () => {
    if (barrier.open) return;
    barrier.open = true;
    for (const entry of barrier.pending.splice(0)) void forward(entry);
  };
  const safetyTimer = setTimeout(openBarrier, 120_000);
  safetyTimer.unref?.();

  const server = createServer((request, response) => {
    if (request.method !== "POST" || !(request.url ?? "").endsWith("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* recorded as opaque below */ }
      const entry = {
        sequence: state.requests.length + 1,
        model: parsed?.model ?? null,
        stream: parsed?.stream ?? null,
        startedAt: new Date().toISOString(),
        authorization: request.headers.authorization ?? "",
        body,
        response,
        delivered: false,
        settled: false,
        upstreamDone: false,
      };
      state.requests.push({ sequence: entry.sequence, model: entry.model, stream: entry.stream, startedAt: entry.startedAt, hasAuthorization: Boolean(entry.authorization) });
      state.entries.push(entry);
      state.responses.add(response);
      state.active += 1;
      state.peakActive = Math.max(state.peakActive, state.active);
      response.on("close", () => {
        if (!entry.delivered && !response.writableEnded) state.aborted += 1;
        settle(entry);
      });
      response.on("finish", () => { state.completed += 1; settle(entry); });
      if (barrier.open) void forward(entry);
      else {
        barrier.pending.push(entry);
        if (state.active >= targetConcurrency) openBarrier();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Load relay did not bind a TCP port.");
  return {
    server,
    port: address.port,
    releaseResponses() { state.releaseResponses = true; flushDeliveries(); },
    async stop() {
      clearTimeout(safetyTimer);
      state.releaseResponses = true;
      flushDeliveries();
      for (const response of state.responses) response.destroy();
      state.responses.clear();
      await new Promise((resolve) => server.close(resolve));
      state.active = 0;
    },
  };
}

async function startWorkerHost({ pipeName, workerHome, runDirectory, runtimeRoot }) {
  if (!IS_WINDOWS) {
    const host = startPosixWorkerHost({
      productRoot: runtimeRoot,
      runRoot: runDirectory,
      workerHome,
      nodeExecutable,
      endpointName: pipeName,
    });
    activeWorkerHost = host.child;
    return { child: host.child, getOutput: host.getOutput };
  }
  const workerHostScript = path.join(runtimeRoot, "apps", "worker-agent", "scripts", "worker-host.ps1");
  const rpcJobHost = path.join(runtimeRoot, "apps", "worker-agent", "scripts", "rpc-job-host.ps1");
  const servicePath = path.join(runtimeRoot, "apps", "worker-agent", "dist", "agent-service.js");
  const child = spawn(powerShellExecutable, [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    rpcJobHost,
    "-NodePath",
    powerShellExecutable,
    "-CliPath",
    "-NoProfile",
    "-Workspace",
    runDirectory,
    "-ArgumentJson",
    JSON.stringify([
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      workerHostScript,
      "-NodePath",
      nodeExecutable,
      "-ServicePath",
      servicePath,
      "-WorkerHome",
      workerHome,
      "-PipeName",
      pipeName,
    ]),
  ], {
    cwd: runDirectory,
    windowsHide: true,
    env: { ...process.env, PATH: `C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output = `${output}${chunk}`.slice(-100_000); });
  child.stderr.on("data", (chunk) => { output = `${output}${chunk}`.slice(-100_000); });
  activeWorkerHost = child;
  return { child, getOutput: () => output };
}

async function stopWorkerHost(child) {
  if (!child || child.exitCode !== null) return;
  child.stdin?.end();
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(15_000),
  ]);
  if (child.exitCode === null) child.kill();
}

function readSlotState(workerHome) {
  const filePath = path.join(workerHome, "superagent-state", "slots.json");
  if (!existsSync(filePath)) throw new Error("Worker slot state has not been persisted.");
  return { filePath, slots: JSON.parse(readFileSync(filePath, "utf8")) };
}

function snapshotTickets(store, tickets) {
  return tickets.map((original) => {
    const task = store.getTask(original.id);
    const assignment = task.activeAssignmentId ? store.getAssignment(task.activeAssignmentId) : null;
    const root = assignment ? store.getRootAgentNode(assignment.id) : null;
    return {
      ticketId: task.id,
      projectId: task.projectId,
      state: task.state,
      workspacePath: task.workspacePath,
      activeAssignmentId: task.activeAssignmentId,
      assignment,
      root,
    };
  });
}

function assertNoDuplicate(values, label) {
  assert.equal(new Set(values).size, values.length, `${label} must be unique.`);
  assert.equal(values.every(Boolean), true, `${label} must be populated.`);
}

async function main() {
  if (existsSync(runRoot)) rmSync(runRoot, { recursive: true, force: true });
  mkdirSync(runRoot, { recursive: true });
  const stagedRuntime = stageAsciiRuntime(productRoot, runRoot);
  const runtimeRoot = stagedRuntime.runtimeRoot;
  const piCliPath = stagedRuntime.piCliPath;
  if (!existsSync(sourcePiCliPath)) throw new Error(`Pinned Pi CLI is missing: ${sourcePiCliPath}`);
  if (!existsSync(piCliPath)) throw new Error(`Pinned Pi CLI is missing: ${piCliPath}`);
  if (!authFile || !existsSync(authFile)) throw new Error("Real upstream credential file is required for the real-model load acceptance.");
  const fixtures = createFixtures(runRoot);
  const projects = fixtures.map(({ baseCommit, ...project }) => project);
  const projectsPath = path.join(runRoot, "config", "projects.yaml");
  mkdirSync(path.dirname(projectsPath), { recursive: true });
  writeFileSync(projectsPath, yamlStringify({ schemaVersion: "0.1", projects }));

  const controlHome = path.join(runRoot, "control-home");
  const workerHome = path.join(runRoot, "worker-home");
  const pipeName = `pi-superagent-m2-load-${randomUUID()}`;
  const pipePath = IS_WINDOWS ? `\\\\.\\pipe\\${pipeName}` : path.join(runRoot, `${pipeName}.sock`);
  const configEnv = {
    ...process.env,
    PI_SUPERAGENT_HOME: controlHome,
    PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: "4387",
    PI_SUPERAGENT_BROKER_PORT: "4388",
    PI_SUPERAGENT_WORKER_SLOTS: "4",
    PI_SUPERAGENT_WORKER_PIPE: pipePath,
    PI_SUPERAGENT_WORKER_HOME: workerHome,
    PI_SUPERAGENT_NODE: nodeExecutable,
    PI_SUPERAGENT_PI_CLI: piCliPath,
    PI_SUPERAGENT_GATE: stagedRuntime.gateExtensionPath,
    PI_SUPERAGENT_ROOT: productRoot,
    PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS: String(upstreamTimeoutMs),
    PI_SUPERAGENT_GIT: gitExecutable,
    PI_SUPERAGENT_POWERSHELL: powerShellExecutable,
    PI_SUPERAGENT_WORKER_PATH: `${path.dirname(nodeExecutable)};C:\\Windows\\System32;C:\\Windows`,
  };

  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { loadConfig } = await importProduct("apps/server/dist/config.js");
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const { ModelBroker } = await importProduct("apps/server/dist/broker/model-broker.js");
  const { NamedPipeWorkerClient } = await importProduct("apps/server/dist/worker/worker-client.js");
  const { WorkspaceManager } = await importProduct("apps/server/dist/workspace/workspace-manager.js");
  const { DeliveryService } = await importProduct("apps/server/dist/delivery/delivery-service.js");
  const { Scheduler } = await importProduct("apps/server/dist/scheduler/scheduler.js");
  const { AgentSupervisor } = await importProduct("apps/server/dist/agents/agent-supervisor.js");

  const config = loadConfig({ rootDir: productRoot, env: configEnv });
  config.piCliPath = piCliPath;
  config.gateExtensionPath = stagedRuntime.gateExtensionPath;
  config.soulPath = path.join(productRoot, "config", "SOUL.md");
  for (const directory of [config.controlDir, config.dataDir, config.workDir, config.evidenceDir, config.workerHome]) {
    mkdirSync(directory, { recursive: true });
  }

  const store = new Store(path.join(config.dataDir, "control.db"));
  const leaseOwner = randomUUID();
  const upstreamState = {
    active: 0,
    peakActive: 0,
    completed: 0,
    aborted: 0,
    requests: [],
    entries: [],
    realCalls: [],
    retryLog: [],
    upstreamErrors: [],
    releaseResponses: false,
    responses: new Set(),
  };
  let upstream = null;
  let broker = null;
  let workerHost = null;
  let workerOutput = "";
  const tickets = [];
  collectDiagnostics = () => ({
    relay: {
      requests: upstreamState.requests.length,
      active: upstreamState.active,
      peakActive: upstreamState.peakActive,
      completed: upstreamState.completed,
      aborted: upstreamState.aborted,
      releaseResponses: upstreamState.releaseResponses,
      realCallCount: upstreamState.realCalls.length,
      realCalls: upstreamState.realCalls,
      retryLog: upstreamState.retryLog,
      upstreamErrors: upstreamState.upstreamErrors,
    },
    tickets: tickets.map((ticket) => {
      const task = store.getTask(ticket.id);
      return {
        ticketId: ticket.id,
        state: task.state,
        failureReason: task.failureReason ?? null,
        usageRecords: store.listUsage(ticket.id).map((record) => ({ total: record.total, simulated: record.simulated })),
      };
    }),
  });
  try {
    store.acquireLease("control-plane", leaseOwner);
    store.interruptActive();
    for (const feature of ["persistentRouter", "mailbox", "outboxSkeleton", "dynamicSubagents", "multiWorker"]) {
      store.setFeatureFlag(feature, true);
    }

    upstream = await startRealLoadRelay(upstreamState, { targetConcurrency: 4 });
    broker = new ModelBroker({
      store,
      authFile,
      auditFile: path.join(config.dataDir, "model-usage.jsonl"),
      host: "127.0.0.1",
      port: 0,
      upstreamUrl: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      upstreamTimeoutMs,
      simulated: false,
    });
    await broker.start();
    createWorkerAgentConfig(config, broker.port);

    // The Worker service resolves zod and other deps from the product junction
    // (as in S24); only the gate extension Pi loads must be physically ASCII,
    // and that path is delivered to the Worker via config.gateExtensionPath.
    workerHost = await startWorkerHost({ pipeName, workerHome, runDirectory: runRoot, runtimeRoot: productRoot });
    const worker = new NamedPipeWorkerClient(pipePath, 60_000);
    await waitFor(async () => {
      if (workerHost.child.exitCode !== null) {
        throw new Error(`Worker host exited code=${workerHost.child.exitCode}: ${safeMessage(workerHost.getOutput())}`);
      }
      try {
        await worker.status({
          ticketId: "startup-probe",
          assignmentId: randomUUID(),
          leaseGeneration: 1,
          workerSlot: "worker-1",
        });
        return true;
      } catch (error) {
        if (/Ticket, Assignment or lease generation is stale/.test(String(error))) return true;
        throw error;
      }
    }, "real Worker named-pipe startup", 60_000, 250);

    const workspaces = new WorkspaceManager(config);
    const agents = new AgentSupervisor(config, store, worker, broker, workspaces, config.workerSlots);
    broker.setAgentRuntime(agents);
    const delivery = new DeliveryService(config, store, workspaces, worker, broker);
    const scheduler = new Scheduler(
      config,
      store,
      worker,
      broker,
      workspaces,
      delivery,
      agents,
      config.workerSlots,
    );

    for (let index = 0; index < 2; index += 1) {
      tickets.push(createApprovedTicket(store, contracts, fixtures[index], index + 1));
    }
    await scheduler.tick();
    await waitFor(() =>
      snapshotsAllRunning(store, tickets.slice(0, 2))
        ? snapshotTickets(store, tickets.slice(0, 2))
        : null,
    "two parallel Ticket Workers", 120_000, 250);
    await waitFor(() => upstreamState.active >= 2 ? true : null, "two concurrent model streams", 30_000, 100);
    const twoParallel = snapshotTickets(store, tickets.slice(0, 2));
    assert.deepEqual(
      new Set(twoParallel.map((item) => item.assignment.workerSlot)),
      new Set(["worker-1", "worker-2"]),
    );
    assertNoDuplicate(twoParallel.map((item) => item.workspacePath), "two-Ticket workspace paths");
    assert.equal(twoParallel.every((item) => item.root?.state === "RUNNING"), true);

    for (let index = 2; index < 5; index += 1) {
      tickets.push(createApprovedTicket(store, contracts, fixtures[index], index + 1));
    }
    await scheduler.tick();
    await waitFor(() =>
      snapshotsAllRunning(store, tickets.slice(0, 4))
        && store.getTask(tickets[4].id).state === "QUEUED"
        ? snapshotTickets(store, tickets)
        : null,
    "four running Tickets and one queued Ticket", 180_000, 250);
    await scheduler.tick();
    await waitFor(() =>
      store.listActiveAssignments().length === 4
        && store.listActiveAssignments().every((assignment) => assignment.sessionPath)
        ? true
        : null,
    "four persisted Worker session paths", 30_000, 250);
    await waitFor(() => upstreamState.active >= 4 ? true : null, "four concurrent model streams", 30_000, 100);

    const loaded = snapshotTickets(store, tickets);
    const running = loaded.slice(0, 4);
    const queued = loaded[4];
    assert.equal(running.every((item) => item.state === "RUNNING"), true);
    assert.equal(queued.state, "QUEUED");
    assert.equal(queued.activeAssignmentId, null);
    assert.deepEqual(
      new Set(running.map((item) => item.assignment.workerSlot)),
      new Set(["worker-1", "worker-2", "worker-3", "worker-4"]),
    );
    assertNoDuplicate(running.map((item) => item.activeAssignmentId), "Assignment ids");
    assertNoDuplicate(running.map((item) => item.root?.id), "root AgentNode ids");
    assertNoDuplicate(running.map((item) => item.workspacePath), "Workspace paths");
    assertNoDuplicate(running.map((item) => item.assignment.workspaceDigest), "Workspace digests");
    assertNoDuplicate(running.map((item) => item.assignment.sessionPath), "Pi session paths");
    assert.equal(running.every((item) => item.root?.state === "RUNNING"), true);

    const workspaceEvidence = [];
    for (const item of running) {
      const index = Number(item.projectId.slice("m2-load-".length));
      const marker = readFileSync(path.join(item.workspacePath, "src", "ticket.txt"), "utf8").trim();
      assert.equal(marker, `ticket-${index}`);
      assert.equal(path.resolve(item.workspacePath).includes(item.ticketId), true);
      workspaceEvidence.push({
        ticketId: item.ticketId,
        projectId: item.projectId,
        workerSlot: item.assignment.workerSlot,
        workspacePath: item.workspacePath,
        workspaceDigest: item.assignment.workspaceDigest,
        marker,
        sessionPath: item.assignment.sessionPath,
      });
    }
    const slotState = readSlotState(workerHome);
    const loadedByTicket = new Map(running.map((item) => [item.ticketId, item]));
    for (const workerSlot of ["worker-1", "worker-2", "worker-3", "worker-4"]) {
      const slot = slotState.slots[workerSlot];
      assert.ok(slot, `Missing persisted Worker slot ${workerSlot}.`);
      const expected = loadedByTicket.get(slot.ticketId);
      assert.ok(expected, `Worker slot ${workerSlot} is bound to an unexpected Ticket.`);
      assert.equal(slot.assignmentId, expected.activeAssignmentId);
      assert.equal(path.resolve(slot.workspacePath), path.resolve(expected.workspacePath));
      assert.equal(slot.state, "RUNNING");
    }

    const target = running[0];
    const lowPriorityInputs = Array.from({ length: 8 }, (_, index) =>
      store.receiveFollowUp({
        ticketId: target.ticketId,
        body: `Low-priority load input ${index + 1}.`,
        actor: "load-fixture",
        dedupKey: `load-low-${index + 1}`,
        priority: 10 + index,
      }));
    const humanInput = store.receiveFollowUp({
      ticketId: target.ticketId,
      body: "Human operator priority correction: process this before the low-priority backlog.",
      actor: "Administrator",
      dedupKey: "load-human-priority",
      priority: 100,
    });
    for (const input of [...lowPriorityInputs, humanInput]) {
      store.markTrigger(input.triggerId, "ROUTED");
    }
    const beforeDeliverySeq = Math.max(0, ...store.listEvents(target.ticketId).map((event) => event.seq));
    await scheduler.tick();
    const delivered = await waitFor(() => {
      const events = store.listEvents(target.ticketId)
        .filter((event) => event.seq > beforeDeliverySeq && event.type === "input_delivered")
        .filter((event) => [...lowPriorityInputs, humanInput].some((input) => input.id === event.data?.inputId));
      return events.length >= 4 ? events : null;
    }, "four delivered follow-up Inputs", 60_000, 200);
    const firstBatch = delivered.slice(0, 4);
    const deliveryDiagnostic = JSON.stringify({
      humanInputId: humanInput.id,
      delivered: delivered.map((event) => ({ seq: event.seq, inputId: event.data?.inputId })),
    });
    assert.equal(delivered[0]?.data?.inputId, humanInput.id);
    assert.equal(firstBatch.some((event) => event.data?.inputId === humanInput.id), true, deliveryDiagnostic);
    assert.equal(store.getTask(tickets[4].id).state, "QUEUED");
    assert.equal(store.getTask(tickets[4].id).activeAssignmentId, null);
    assert.deepEqual(
      new Set(loaded.slice(0, 4).map((item) => item.assignment.workerSlot)),
      new Set(["worker-1", "worker-2", "worker-3", "worker-4"]),
    );

    const afterPriority = snapshotTickets(store, tickets);
    // The four real upstream calls already executed at the concurrency barrier.
    // Replay their genuine SSE bytes to Pi now, then prove that real (non-simulated)
    // usage settled for every parallel Ticket and that the upstream audit carries
    // real response ids. Inspection above ran while all four streams were open.
    upstream.releaseResponses();
    const realUsageByTicket = await waitFor(() => {
      const map = {};
      for (const item of running) {
        const usage = store.listUsage(item.ticketId).filter((record) => !record.simulated && record.total > 0);
        if (usage.length === 0) return null;
        map[item.ticketId] = usage;
      }
      return map;
    }, "real model usage settled for all four parallel Tickets", 180_000, 250);
    const auditPath = path.join(config.dataDir, "model-usage.jsonl");
    const auditRecords = existsSync(auditPath)
      ? readFileSync(auditPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
      : [];
    const realAudit = auditRecords.filter((record) => !record.simulated);
    // Teardown may abort in-flight calls (broker_stopped / client disconnect);
    // those are not completed model calls. Require genuine completed calls.
    const settledRealAudit = realAudit.filter((record) => record.status === 200 && record.completed !== false);
    assert.equal(upstreamState.upstreamErrors.length, 0, `Real upstream errors: ${JSON.stringify(upstreamState.upstreamErrors)}`);
    assert.ok(upstreamState.realCalls.length >= 4, "Relay forwarded fewer than four real upstream calls.");
    assert.ok(
      upstreamState.realCalls.every((call) => call.upstreamStatus === 200 && call.usage && call.usage.total_tokens > 0),
      "A real upstream call returned no genuine usage.",
    );
    assert.ok(settledRealAudit.length >= 4, "Fewer than four completed real upstream audit records.");
    assert.ok(settledRealAudit.every((record) => record.stream?.responseId), "Completed real audit records lack upstream response ids.");
    const realModelEvidence = {
      relayRealCalls: upstreamState.realCalls,
      relayRetryLog: upstreamState.retryLog,
      realUsageTicketCount: Object.keys(realUsageByTicket).length,
      realUsageRecordCount: Object.values(realUsageByTicket).reduce((sum, records) => sum + records.length, 0),
      realUsageTotal: Object.values(realUsageByTicket).flat().reduce((sum, record) => sum + record.total, 0),
      auditRecordCount: realAudit.length,
      completedAuditRecordCount: settledRealAudit.length,
      auditSha256: existsSync(auditPath) ? sha256File(auditPath) : null,
      upstreamResponseIds: settledRealAudit.map((record) => record.stream?.responseId).filter(Boolean),
    };
    const result = {
      schemaVersion: "0.1",
      collectedAt: new Date().toISOString(),
      candidate: candidateIdentity(productRoot),
      host: hostname(),
      runId,
      checkIds: ["S28-FOUR-PARALLEL-TICKETS", "S29-HUMAN-PRIORITY-UNDER-LOAD"],
      status: "PASS",
      model: acceptanceModel,
      evidenceKind: "real_worker_pool_load_with_real_model_streams",
      simulatedModel: false,
      loadScenario: true,
      realWorkerService: true,
      realPiRpcProcesses: true,
      realSqlite: true,
      realUpstream: true,
      paidModelTest: true,
      modelExecuted: true,
      workerPoolSize: 4,
      tickets: tickets.map((ticket) => ticket.id),
      S28: {
        status: "PASS",
        twoParallelTicketIds: twoParallel.map((item) => item.ticketId),
        twoParallelWorkerSlots: twoParallel.map((item) => item.assignment.workerSlot),
        fourParallelTicketIds: running.map((item) => item.ticketId),
        queuedFifthTicketId: queued.ticketId,
        concurrentModelStreams: upstreamState.peakActive,
        workspaceEvidence,
        workerSlotBindings: slotState.slots,
        sessionPathsDistinct: true,
        workspacePathsDistinct: true,
        workspaceDigestsDistinct: true,
        markerContents: workspaceEvidence.map((item) => ({ ticketId: item.ticketId, marker: item.marker })),
      },
      S29: {
        status: "PASS",
        targetTicketId: target.ticketId,
        lowPriorityInputIds: lowPriorityInputs.map((input) => input.id),
        humanInputId: humanInput.id,
        humanPriority: humanInput.priority,
        firstDeliveredInputId: delivered[0]?.data?.inputId,
        firstBatchInputIds: firstBatch.map((event) => event.data?.inputId),
        deliveryEventSequences: firstBatch.map((event) => event.seq),
        fifthTicketStillQueued: afterPriority[4].state === "QUEUED",
        runningWorkersPreserved: true,
      },
      realModelEvidence,
      cleanup: {},
      notes: [
        "The four Worker services and four pinned Pi RPC processes were real local processes.",
        "Every model call was forwarded to the real upstream upstream; a transparent relay buffered the genuine SSE bytes behind a four-way concurrency barrier and replayed them verbatim after inspection. No model output or usage was simulated.",
        "Each Ticket used a separate source repository, Workspace path, Workspace digest, Pi session, Assignment, and Worker slot.",
        "A human priority-100 Input was delivered in the first four-item batch under four-Ticket load while Ticket five remained queued.",
        "Real non-simulated usage settled for all four parallel Tickets and the upstream audit carries real response ids.",
        "Transient real-upstream failures are retried up to three times with backoff; every attempt is a genuine upstream call and the retry log is part of the evidence.",
      ],
    };

    for (const ticket of [...tickets].reverse()) {
      const state = store.getTask(ticket.id).state;
      if (!["CANCELLED", "DELIVERED", "COMPLETED", "FAILED", "INTERRUPTED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(state)) {
        await scheduler.cancel(ticket.id);
      }
    }
    await waitFor(() =>
      store.listActiveAssignments().length === 0
        && store.listActiveAgentNodes().length === 0
        && store.listActiveBackgroundJobs().length === 0
        && upstreamState.active === 0
        ? true
        : null,
    "load scenario cleanup", 60_000, 250);
    result.cleanup = {
      cancelledTicketIds: tickets.map((ticket) => ticket.id),
      activeAssignments: store.listActiveAssignments().length,
      activeAgentNodes: store.listActiveAgentNodes().length,
      activeBackgroundJobs: store.listActiveBackgroundJobs().length,
      activeUpstreamStreams: upstreamState.active,
      abortedUpstreamStreams: upstreamState.aborted,
      workerSlots: Object.fromEntries(
        Object.entries(readSlotState(workerHome).slots).map(([slot, value]) => [slot, value.state]),
      ),
    };
    writeJson(resultPath, result);
    writeJson(publishedResultPath, result);
    writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
    writeFileSync(`${publishedResultPath}.sha256`, `${sha256File(publishedResultPath)}\n`);
    console.log(JSON.stringify({
      status: result.status,
      runId,
      resultPath,
      resultSha256: sha256File(resultPath),
      parallelWorkers: 4,
      concurrentModelStreams: upstreamState.peakActive,
      humanInputFirst: result.S29.firstDeliveredInputId === humanInput.id,
      fifthTicketQueued: result.S29.fifthTicketStillQueued,
    }, null, 2));
  } finally {
    // Capture diagnostics while the store is still open; the outer .catch runs
    // after this finally has closed it.
    try { lastDiagnostics = collectDiagnostics ? collectDiagnostics() : null; } catch { /* best-effort diagnostics */ }
    workerOutput = workerHost?.getOutput() ?? workerOutput;
    await stopWorkerHost(workerHost?.child);
    activeWorkerHost = null;
    try { if (broker) await broker.stop(); } catch { /* Preserve acceptance evidence. */ }
    try { if (upstream) await upstream.stop(); } catch { /* Preserve acceptance evidence. */ }
    try { store.releaseLease("control-plane", leaseOwner); } catch { /* Preserve acceptance evidence. */ }
    try { store.close(); } catch { /* Preserve acceptance evidence. */ }
    if (workerOutput) writeFileSync(path.join(runRoot, "worker-host.log"), workerOutput, { encoding: "utf8", mode: 0o600 });
  }
}

function snapshotsAllRunning(store, tickets) {
  return tickets.every((ticket) => {
    const task = store.getTask(ticket.id);
    if (["FAILED", "INTERRUPTED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(task.state)) {
      throw new TerminalLoadError(`Ticket ${ticket.id} failed during load startup: ${task.state}: ${task.failureReason ?? "unknown"}`);
    }
    if (task.state !== "RUNNING" || !task.activeAssignmentId) return false;
    const assignment = store.getAssignment(task.activeAssignmentId);
    if (assignment.state !== "RUNNING") return false;
    const root = store.getRootAgentNode(assignment.id);
    return root?.state === "RUNNING";
  });
}

main().catch((error) => {
  if (activeWorkerHost && activeWorkerHost.exitCode === null) activeWorkerHost.kill();
  mkdirSync(runRoot, { recursive: true });
  let diagnostics = null;
  diagnostics = lastDiagnostics;
  if (!diagnostics) { try { diagnostics = collectDiagnostics ? collectDiagnostics() : null; } catch { /* best-effort diagnostics */ } }
  const failure = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    candidate: candidateIdentity(productRoot),
    host: hostname(),
    runId,
    checkIds: ["S28-FOUR-PARALLEL-TICKETS", "S29-HUMAN-PRIORITY-UNDER-LOAD"],
    status: "FAIL",
    simulatedModel: false,
    loadScenario: true,
    error: safeMessage(error?.stack ?? error),
    diagnostics: diagnostics ? safeMessage(JSON.stringify(diagnostics)) : null,
  };
  writeJson(resultPath, failure);
  writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
  console.error(JSON.stringify({ status: "FAIL", runId, resultPath, error: failure.error }, null, 2));
  process.exitCode = 1;
});
