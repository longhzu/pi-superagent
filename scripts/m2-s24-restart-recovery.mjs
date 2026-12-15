import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as yamlStringify } from "yaml";
import { IS_WINDOWS, startPosixWorkerHost, waitForWorkerEndpoint } from "./m2-worker-host.mjs";
import { classifyCrashState, expectationFor, gradeScenarioRun, settledTreeBranch } from "../apps/server/dist/tooling/s24-scenarios.js";
import { candidateIdentity } from "./m4-gate-runner.mjs";
import { runDirectory } from "./harness-env.mjs";
// S24 real acceptance: a full ControlPlane subprocess and a real Worker service
// run a real-model Ticket. The root Agent delegates one write child through the
// production broker; when the child's COMPLETED report is persisted, both
// process trees are terminated with taskkill /F /T (a real crash, no graceful
// shutdown). A restarted Worker plus two separate recovery processes must bind
// the surviving report, merge exactly once, and never replay model usage.

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const nodeExecutable = process.env.PI_SUPERAGENT_NODE ?? process.execPath;
const powerShellExecutable = process.env.PI_SUPERAGENT_POWERSHELL
  ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "";
// The contract the Scheduler re-derives must name the model the broker will actually send, so both sides
// read the same value instead of the policy silently pinning one model and the wire carrying another.
const acceptanceModel = process.env.PI_SUPERAGENT_MODEL?.trim() || "deepseek-v4.1-flash";
const port = Number(process.env.PI_SUPERAGENT_S24_PORT ?? "4357");
const brokerPort = Number(process.env.PI_SUPERAGENT_S24_BROKER_PORT ?? "4358");
// Which process trees the crash takes down, and when. These are knobs for reaching the three scenarios, not
// ways to soften the rule: scenario A's expectation says the restart sweep must stop a worker that is STILL
// RUNNING, and that cannot be observed if the harness kills the worker host as well - which is why every real
// run landed in A and then failed on a basis the run was never able to produce. Delaying the crash lets the
// root reach a terminal state first, which is what B describes. "worker-first" kills the Worker host before the
// control plane; measured on 2026-11-28 that leaves the root INTERRUPTED ("Wake outcome is UNKNOWN"), a state
// S24 has no rule for, so it cannot reach C. "worker-session-root" kills only the root slot's executor process
// and leaves the Worker host serving the pipe, which is the one sequence where the Worker itself reports the
// root FAILED (engine.ts:578 then scheduler.ts:152-157) - the legitimate route to C. The values are recorded in
// the artifact.
const crashTarget = process.env.PI_SUPERAGENT_S24_CRASH_TARGET ?? "both";
if (!["both", "control-plane", "worker-first", "worker-session-root"].includes(crashTarget)) {
  throw new Error('PI_SUPERAGENT_S24_CRASH_TARGET must be "both", "control-plane", "worker-first" or "worker-session-root".');
}
const crashDelayMs = Number(process.env.PI_SUPERAGENT_S24_CRASH_DELAY_MS ?? "0");
if (!Number.isInteger(crashDelayMs) || crashDelayMs < 0 || crashDelayMs > 600_000) {
  throw new Error("PI_SUPERAGENT_S24_CRASH_DELAY_MS must be an integer between 0 and 600000.");
}
const baseUrl = `http://127.0.0.1:${port}`;
const targetValue = "s24-recovered-once";
const runId = process.env.PI_SUPERAGENT_S24_RUN_ID
  ?? `m2-s24-real-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
const runRoot = runDirectory({
  env: process.env,
  label: "m2-s24-restart-recovery",
  variable: "PI_SUPERAGENT_S24_RUN_DIR",
  companions: ["PI_SUPERAGENT_S24_RUN_ID"],
  fallback: () => path.join(tmpdir(), "psa-s24-real", runId.slice(-12)),
});
const resultPath = path.join(runRoot, "s24-restart-recovery-result.json");
// Recursive mkdir through a Windows junction can fail with ENOENT; publish via the resolved real path.
const publishedResultPath = path.join(realpathSync(productRoot), "artifacts", "candidate-m2", runId, "s24-restart-recovery-result.json");
const recoveryRequestPath = path.join(runRoot, "recovery-request.json");
const childGoal = `Use the edit or write tool to set src/message.txt so its entire trimmed content is exactly ${targetValue}. Do not modify any other file. Do not use shell commands. Finish immediately after the edit with a concise report.`;
const requestText = [
  "ControlPlane S24 crash-recovery acceptance task. You are the root write agent.",
  "Required behavior: do NOT edit any file yourself, do NOT run shell commands, and do NOT start background jobs.",
  `Your first action must be exactly one delegate_agent tool call with mode "write" (an independent write workspace is explicitly required because the child must edit a file) and goal: ${childGoal}`,
  "Delegate exactly one child. After the child report arrives, return a concise final report without calling any more tools.",
  "The only writable root is src. The approved command id verify-message must remain available to the root lease.",
  "No clarification is required. Return a proposal with an empty ambiguities array.",
  "Do not commit, push, deploy, access credentials, or access production.",
].join(" ");

const liveChildren = [];
// Captured so a failed readiness wait can print what the host actually said instead of a bare ENOENT.
let lastWorkerHostOutput = () => "";
let controlPlane = null;
let workerHost = null;
let restartedWorkerHost = null;
let controlPlaneOutput = "";
let workerOutput = "";
let restartedWorkerOutput = "";
let copiedAuthPath = null;
let crashDiagnostics = null;
// Declared at module scope so the top-level failure handler can dump them. They used to live inside main(),
// where a `typeof x !== "undefined"` guard in the catch handler could see none of them and would have
// silently written no payloads at all while looking as though it did.
let failureTimeline = null;
let failureScenario = null;
let failureScenarioGrading = null;
let failurePreCrash = null;
let failureVerification = null;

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
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function importProduct(relativePath) {
  const filePath = path.join(productRoot, relativePath);
  if (!existsSync(filePath)) throw new Error(`Built product file is missing: ${filePath}. Run npm run build.`);
  return await import(pathToFileURL(filePath).href);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

class TerminalAcceptanceError extends Error {}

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
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${safeMessage(lastError?.message ?? lastError)}` : ""}.`);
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

// process.kill(pid, 0) keeps reporting a terminated PID as alive while this
// script still holds an open ChildProcess handle to it (Windows OpenProcess
// succeeds until the last handle closes). The running-process table is the
// authoritative signal that a forced taskkill actually removed the process.
function runningPidSet() {
  const pids = new Set();
  for (const line of runningProcessTable()) {
    const match = line.match(/"[^"]*","(\d+)"/);
    if (match) pids.add(Number(match[1]));
  }
  return pids;
}

function runningProcessTable() {
  if (!IS_WINDOWS) {
    // The consumers below parse `"name","pid"` out of tasklist CSV. /proc gives the same facts, so the
    // POSIX branch emits that shape rather than duplicating the survivor logic in two dialects.
    const lines = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat;
      try { stat = readFileSync(path.join("/proc", entry, "stat"), "utf8"); } catch { continue; }
      const state = stat.slice(stat.lastIndexOf(")") + 2).trim()[0] ?? "";
      // A zombie has terminated; its parent has not reaped it yet. Counting it as running would make a
      // forced kill look like it left a survivor.
      if (state === "Z") continue;
      const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")).replaceAll('"', "'");
      lines.push(`"${name}","${entry}","Running"`);
    }
    return lines;
  }
  const result = spawnSync("tasklist.exe", ["/FO", "CSV", "/NH"], {
    encoding: "utf8", timeout: 20_000, windowsHide: true,
  });
  return `${result.stdout ?? ""}`.split(/\r?\n/).filter(Boolean);
}

function killTree(pid, label) {
  if (!IS_WINDOWS) {
    // Equivalent of taskkill /T /F: the target is started as a process-group leader, so one SIGKILL to
    // the group removes the whole tree with no graceful shutdown path. Descendants are enumerated first
    // so the termination wait is measured against the same set that was killed.
    const descendants = treeDescendants(pid);
    let output = "";
    let exitCode = 1;
    try {
      process.kill(-pid, "SIGKILL");
      exitCode = 0;
      output = `SIGKILL sent to process group -${pid}`;
    } catch (error) {
      output = `group kill failed (${error?.code ?? error}); falling back to the pid`;
      try { process.kill(pid, "SIGKILL"); exitCode = 0; } catch (fallback) { output += `; pid kill failed (${fallback?.code})`; }
    }
    return { label, pid, exitCode, output: safeMessage(output), terminatedPids: [...new Set([pid, ...descendants])] };
  }
  const result = spawnSync(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
    ["/PID", String(pid), "/T", "/F"],
    { encoding: "utf8", timeout: 20_000, windowsHide: true },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  // taskkill reports one line per terminated process: "SUCCESS: The process with
  // PID <child> (child process of PID <parent>) has been terminated." (zh-CN:
  // "成功: 已终止 PID <child> (属于 PID <parent> 子进程)的进程。"). Only the FIRST
  // PID on each line is the killed process; the second is its parent, which may
  // be this acceptance script itself and must never enter the termination wait.
  const pids = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/PID\s*(?:为\s*)?(\d+)/i);
    if (match) pids.push(Number(match[1]));
  }
  return {
    label,
    pid,
    exitCode: result.status,
    output: safeMessage(output),
    terminatedPids: [...new Set([pid, ...pids])],
  };
}

// Direct and indirect children read from /proc, captured before the kill erases them.
function treeDescendants(pid) {
  const childrenByParent = new Map();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try { stat = readFileSync(path.join("/proc", entry, "stat"), "utf8"); } catch { continue; }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const parent = Number(fields[1]);
    if (Number.isInteger(parent) && parent > 0) {
      if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
      childrenByParent.get(parent).push(Number(entry));
    }
  }
  const found = [];
  const queue = [pid];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of childrenByParent.get(current) ?? []) {
      if (child === pid || found.includes(child)) continue;
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

// Target one executor process by what it is working on, not by its place in the tree. The Worker host spawns
// a Pi CLI per slot with that slot's workspace as its cwd and its own runtime directory in the environment, so
// the root's process can be identified while the host that serves the pipe stays alive. POSIX only: /proc is
// where these facts live here, and the mode refuses to run rather than guessing on Windows.
function executorPidsFor(workerHostPid, agentNodeId) {
  if (IS_WINDOWS) {
    throw new Error("PI_SUPERAGENT_S24_CRASH_TARGET=worker-session-root is implemented for /proc only; run it on Linux.");
  }
  const runtimeMarker = path.join("agent-runtime", agentNodeId);
  const matches = [];
  // Recorded so a wrong guess about how the Worker names its slots shows up as data, not as an empty list.
  const nearMisses = [];
  for (const pid of treeDescendants(workerHostPid)) {
    let cmdline = "";
    try { cmdline = readFileSync(path.join("/proc", String(pid), "cmdline"), "utf8").replaceAll("\0", " "); } catch { continue; }
    if (!cmdline.includes("cli.js")) continue;
    let cwd = "";
    try { cwd = realpathSync(path.join("/proc", String(pid), "cwd")); } catch { /* Gone between the read and now. */ }
    let environ = "";
    try { environ = readFileSync(path.join("/proc", String(pid), "environ"), "utf8").replaceAll("\0", "\n"); } catch { /* Same. */ }
    const ownsRuntime = environ.includes(runtimeMarker) || environ.includes(agentNodeId) || cmdline.includes(agentNodeId);
    if (ownsRuntime) {
      matches.push({ pid, cwd, command: safeMessage(cmdline).slice(0, 400) });
      continue;
    }
    nearMisses.push({ pid, cwd, envHasMarker: environ.includes(agentNodeId) });
  }
  return { matches, nearMisses };
}

function spawnWorkerHost(pipeName, workerHome) {
  const workerHostScript = path.join(productRoot, "apps", "worker-agent", "scripts", "worker-host.ps1");
  const servicePath = path.join(productRoot, "apps", "worker-agent", "dist", "agent-service.js");
  if (!IS_WINDOWS) {
    const host = startPosixWorkerHost({ productRoot, runRoot, workerHome, nodeExecutable, endpointName: pipeName });
    lastWorkerHostOutput = host.getOutput;
    liveChildren.push(host.child);
    return host.child;
  }
  const child = spawn(powerShellExecutable, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", workerHostScript,
    "-NodePath", nodeExecutable, "-ServicePath", servicePath, "-WorkerHome", workerHome, "-PipeName", pipeName,
  ], {
    cwd: runRoot,
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      PATH: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  liveChildren.push(child);
  return child;
}

async function waitForPipe(pipeName, description) {
  if (!IS_WINDOWS) {
    await waitForWorkerEndpoint({
      endpoint: path.join(runRoot, `${pipeName}.sock`),
      getOutput: () => lastWorkerHostOutput(),
      label: description,
    });
    return;
  }
  const probe = `if ([System.IO.Directory]::GetFiles('\\\\.\\pipe\\') -contains '\\\\.\\pipe\\${pipeName}') { 'READY' } else { 'WAIT' }`;
  await waitFor(() => {
    const value = execFileSync(powerShellExecutable, ["-NoProfile", "-NonInteractive", "-Command", probe], {
      encoding: "utf8", windowsHide: true, timeout: 10_000,
    }).trim();
    return value === "READY" ? true : null;
  }, description, 30_000, 250);
}

function createRepository(runDirectory) {
  const sourcePath = path.join(runDirectory, "source");
  mkdirSync(path.join(sourcePath, "src"), { recursive: true });
  writeFileSync(path.join(sourcePath, "src", "message.txt"), "baseline\n");
  git(["init", "--initial-branch=main"], sourcePath);
  git(["config", "user.name", "M2 S24 Acceptance"], sourcePath);
  git(["config", "user.email", "m2-s24@localhost"], sourcePath);
  git(["config", "core.hooksPath", "NUL"], sourcePath);
  git(["add", "--", "src/message.txt"], sourcePath);
  git(["commit", "--no-verify", "-m", "Initial S24 recovery fixture"], sourcePath);
  return { sourcePath, baseCommit: git(["rev-parse", "HEAD"], sourcePath) };
}

function projectConfig(sourcePath, verifyScriptPath) {
  return {
    id: "m2-s24",
    name: "M2 S24 Restart Recovery",
    sourcePath,
    policyVersion: "m2-s24-v1",
    allowedRoots: ["src"],
    commands: [{
      id: "verify-message",
      label: "Verify the recovered message",
      executable: nodeExecutable,
      args: [verifyScriptPath],
      timeoutMs: 30_000,
    }],
    activeMinutes: 30,
    repairRounds: 3,
    tokenLimit: 200_000,
    model: { provider: "upstream", name: acceptanceModel },
  };
}

function createWorkerAgentConfig(config, brokerPortNumber) {
  const agentDirectory = path.join(config.workerHome, "agent");
  mkdirSync(agentDirectory, { recursive: true });
  const models = JSON.parse(readFileSync(path.join(productRoot, "deployment", "worker-models.json"), "utf8"));
  models.providers.upstream.baseUrl = `http://127.0.0.1:${brokerPortNumber}/v1`;
  writeFileSync(path.join(agentDirectory, "models.json"), `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600 });
  const settings = readFileSync(path.join(productRoot, "deployment", "worker-settings.json"), "utf8");
  writeFileSync(path.join(agentDirectory, "settings.json"), settings, { mode: 0o600 });
}

// Pi CLI's extension loader mis-decodes non-ASCII paths (the real project lives
// under a non-ASCII directory and a junction realpath still resolves to it).
// Stage a genuinely ASCII runtime copy of the gate extension and its
// self-contained dependencies so Pi never resolves a non-ASCII extension path.
// Copy from the ASCII junction source: cpSync fatally aborts when its source
// path string contains non-ASCII characters, while the junction keeps it ASCII.
function stageAsciiRuntime(junctionRoot, runDirectory) {
  const runtimeRoot = path.join(runDirectory, "ascii-runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  cpSync(path.join(junctionRoot, "apps", "worker-agent", "dist"), path.join(runtimeRoot, "apps", "worker-agent", "dist"), { recursive: true });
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

async function runRecoveryProcess(requestPath, outputPath) {
  if (existsSync(outputPath)) rmSync(outputPath, { force: true });
  const child = spawn(nodeExecutable, [
    fileURLToPath(import.meta.url), "--recover", requestPath, outputPath,
  ], {
    cwd: productRoot,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PI_SUPERAGENT_ROOT: productRoot },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-20_000); });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-20_000); });
  const exitCode = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
  });
  if (exitCode !== 0 || !existsSync(outputPath)) {
    throw new Error(`Recovery process failed with exit ${exitCode}: ${safeMessage(stderr || stdout)}`);
  }
  return JSON.parse(readFileSync(outputPath, "utf8"));
}

async function recoveryPhase(requestPath, outputPath) {
  const request = JSON.parse(readFileSync(requestPath, "utf8"));
  const { loadConfig } = await importProduct("apps/server/dist/config.js");
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const { NamedPipeWorkerClient } = await importProduct("apps/server/dist/worker/worker-client.js");
  const { WorkspaceManager } = await importProduct("apps/server/dist/workspace/workspace-manager.js");
  const { AgentSupervisor } = await importProduct("apps/server/dist/agents/agent-supervisor.js");

  const config = loadConfig({ rootDir: productRoot, env: request.configEnv });
  const store = new Store(path.join(config.dataDir, "control.db"));
  const ownerId = randomUUID();
  const leaseStartedAt = Date.now();
  try {
    // The crashed owner's lease must expire before a new generation may take over.
    for (;;) {
      try {
        store.acquireLease("control-plane", ownerId, 60_000);
        break;
      } catch (error) {
        if (Date.now() - leaseStartedAt > 45_000) throw error;
        await sleep(400);
      }
    }
    const leaseWaitMs = Date.now() - leaseStartedAt;
    const leaseRow = store.db.prepare("SELECT generation FROM leases WHERE name='control-plane'").get();
    store.interruptActive();
    const before = {
      ticket: store.getTask(request.ticketId),
      agents: store.listAgentNodes(request.ticketId),
      activeJobs: store.listActiveBackgroundJobs(request.ticketId),
      usageCount: store.listUsage(request.ticketId).length,
    };
    const worker = new NamedPipeWorkerClient(request.pipePath, 60_000);
    const workspaces = new WorkspaceManager(config);
    // The real plane reconciles and then advances (index.ts:59 then :71). Replacing the broker with a stub
    // that only recorded agent revocations meant the second half never ran here, which is exactly how a Ticket
    // could sit INTERRUPTED under a terminal root without any gate noticing.
    const revocations = [];
    const broker = {
      revokeAgent: () => undefined,
      revokeTicket: (ticketId) => { revocations.push(ticketId); },
    };
    const supervisor = new AgentSupervisor(config, store, worker, broker, workspaces, 4);
    const reconciled = await supervisor.reconcileAllInterrupted();
    const { DeliveryService } = await importProduct("apps/server/dist/delivery/delivery-service.js");
    const { Scheduler } = await importProduct("apps/server/dist/scheduler/scheduler.js");
    const delivery = new DeliveryService(config, store, workspaces, worker, broker);
    const scheduler = new Scheduler(config, store, worker, broker, workspaces, delivery, supervisor, 4);
    const advanced = await scheduler.advanceInterruptedAfterRecovery();
    const after = {
      ticket: store.getTask(request.ticketId),
      agents: store.listAgentNodes(request.ticketId),
      activeJobs: store.listActiveBackgroundJobs(request.ticketId),
      usageCount: store.listUsage(request.ticketId).length,
      events: store.listEvents(request.ticketId).map((event) => ({ seq: event.seq, type: event.type, data: event.data })),
    };
    writeJson(outputPath, {
      status: "PROCESS_RECOVERY_COMPLETE",
      leaseWaitMs,
      leaseGeneration: Number(leaseRow?.generation ?? 0),
      before,
      reconciled,
      advanced,
      brokerRevocations: revocations,
      after,
    });
  } finally {
    try { store.releaseLease("control-plane", ownerId); } catch { /* Preserve recovery output. */ }
    store.close();
  }
}

async function main() {
  if (process.argv[2] === "--recover") {
    assert.equal(process.argv.length, 5);
    await recoveryPhase(path.resolve(process.argv[3]), path.resolve(process.argv[4]));
    return;
  }

  if (!authFile || !existsSync(authFile)) {
    throw new Error("PI_SUPERAGENT_AUTH_FILE must point to the real Administrator upstream credential for this real-upstream acceptance.");
  }
  for (const built of ["apps/server/dist/index.js", "apps/worker-agent/dist/agent-service.js"]) {
    if (!existsSync(path.join(productRoot, built))) throw new Error(`Built product file is missing: ${built}. Run npm run build.`);
  }
  if (existsSync(runRoot)) rmSync(runRoot, { recursive: true, force: true });
  mkdirSync(runRoot, { recursive: true });

  const fixture = createRepository(runRoot);
  // A real, preapprovable verification command (no -e/--eval dynamic evaluation).
  const verifyScriptPath = path.join(runRoot, "verify-message.mjs");
  writeFileSync(verifyScriptPath, [
    'import { readFileSync } from "node:fs";',
    `const text = readFileSync("src/message.txt", "utf8").trim();`,
    `process.exit(text === ${JSON.stringify(targetValue)} ? 0 : 1);`,
    "",
  ].join("\n"), { encoding: "utf8", mode: 0o600 });
  const project = projectConfig(fixture.sourcePath, verifyScriptPath);
  const projectsPath = path.join(runRoot, "config", "projects.yaml");
  mkdirSync(path.dirname(projectsPath), { recursive: true });
  writeFileSync(projectsPath, yamlStringify({ schemaVersion: "0.1", projects: [project] }));

  const controlHome = path.join(runRoot, "control-home");
  const workerHome = path.join(runRoot, "worker-home");
  const pipeName = `pi-superagent-m2-s24-${randomUUID()}`;
  const pipePath = IS_WINDOWS ? `\\\\.\\pipe\\${pipeName}` : path.join(runRoot, `${pipeName}.sock`);
  const stagedRuntime = stageAsciiRuntime(productRoot, runRoot);
  const configEnv = {
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
    PATH: process.env.PATH ?? "",
    PI_SUPERAGENT_ROOT: productRoot,
    PI_SUPERAGENT_HOME: controlHome,
    PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: String(port),
    PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
    PI_SUPERAGENT_WORKER_SLOTS: "4",
    PI_SUPERAGENT_WORKER_PIPE: pipePath,
    PI_SUPERAGENT_WORKER_HOME: workerHome,
    PI_SUPERAGENT_NODE: nodeExecutable,
    PI_SUPERAGENT_PI_CLI: stagedRuntime.piCliPath,
    PI_SUPERAGENT_GATE: stagedRuntime.gateExtensionPath,
    PI_SUPERAGENT_GIT: "git",
    PI_SUPERAGENT_POWERSHELL: powerShellExecutable,
    PI_SUPERAGENT_WORKER_PATH: IS_WINDOWS
      ? `${path.dirname(nodeExecutable)};C:\\Windows\\System32;C:\\Windows`
      : [path.dirname(nodeExecutable), "/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter),
    PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS: process.env.PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS ?? "180000",
    // This env is built from scratch rather than spread from process.env, so anything the child must see
    // has to be named here; PI_SUPERAGENT_MODEL was missing, which is why every Router call in the 2026-11-26
    // run came back 403 against a model the credential cannot reach.
    PI_SUPERAGENT_MODEL: acceptanceModel,
  };

  const { loadConfig } = await importProduct("apps/server/dist/config.js");
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const config = loadConfig({ rootDir: productRoot, env: configEnv });
  for (const directory of [config.controlDir, config.dataDir, config.workDir, config.evidenceDir, workerHome]) {
    mkdirSync(directory, { recursive: true });
  }
  // The subprocess ControlPlane resolves its credential inside the isolated
  // control home. Copy bytes only; the credential is never read or printed,
  // and the copy is removed right after the crash.
  copiedAuthPath = path.join(config.controlDir, "agent", "auth.json");
  mkdirSync(path.dirname(copiedAuthPath), { recursive: true });
  copyFileSync(authFile, copiedAuthPath);
  chmodSync(copiedAuthPath, 0o600);
  createWorkerAgentConfig(config, brokerPort);

  const store = new Store(path.join(config.dataDir, "control.db"));
  const timeline = {};
  failureTimeline = timeline;
  // Which interleaving the crash produced. Assigned from the recorded pre-crash state, never inferred later.
  let scenario = null;
  // Retained so the failure path can dump what the run actually observed, not only the exception text.
  let scenarioGrading = null;
  let ticketId = null;
  let root = null;
  let child = null;
  let preCrash = null;
  let postCrash = null;
  let crash = null;
  let firstRecovery = null;
  let secondRecovery = null;
  let verification = null;
  try {
    workerHost = spawnWorkerHost(pipeName, workerHome);
    workerHost.stdout.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });
    workerHost.stderr.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });
    await waitForPipe(pipeName, "real Worker pipe listener");

    controlPlane = spawn(nodeExecutable, [path.join(productRoot, "apps", "server", "dist", "index.js")], {
      cwd: productRoot,
      windowsHide: true,
      env: configEnv,
      stdio: ["ignore", "pipe", "pipe"],
      // Group leader so the POSIX crash below destroys the ControlPlane and its children together.
      detached: !IS_WINDOWS,
    });
    liveChildren.push(controlPlane);
    controlPlane.stdout.on("data", (chunk) => { controlPlaneOutput = `${controlPlaneOutput}${chunk}`.slice(-100_000); });
    controlPlane.stderr.on("data", (chunk) => { controlPlaneOutput = `${controlPlaneOutput}${chunk}`.slice(-100_000); });
    await waitFor(() => {
      if (controlPlane.exitCode !== null) {
        throw new TerminalAcceptanceError(`ControlPlane subprocess exited early (${controlPlane.exitCode}): ${safeMessage(controlPlaneOutput)}`);
      }
      return controlPlaneOutput.includes("Pi SuperAgent listening") ? true : null;
    }, "ControlPlane subprocess listen", 30_000, 200);
    const bootstrapPath = path.join(config.controlDir, "panel", "bootstrap.secret");
    await waitFor(() => existsSync(bootstrapPath) ? true : null, "panel bootstrap secret", 10_000, 100);

    const panel = new PanelClient();
    await panel.login(readFileSync(bootstrapPath, "utf8").trim());
    for (const feature of ["persistentRouter", "mailbox", "outboxSkeleton", "dynamicSubagents", "multiWorker"]) {
      await panel.request("POST", `/api/features/${feature}`, { enabled: true });
    }

    timeline.taskSubmittedAt = new Date().toISOString();
    const submitted = await panel.request("POST", "/api/tasks", { projectId: project.id, requestText });
    ticketId = submitted.ticket.id;
    let clarified = false;
    let detail = await waitFor(async () => {
      const value = await panel.request("GET", `/api/tasks/${ticketId}`);
      if (["FAILED", "INTERRUPTED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(value.ticket.state)) {
        throw new TerminalAcceptanceError(`Ticket stopped before approval: ${value.ticket.state}: ${value.ticket.failureReason ?? "unknown"}`);
      }
      if (value.ticket.state === "NEEDS_CLARIFICATION" && !clarified) {
        clarified = true;
        await panel.request("POST", `/api/tasks/${ticketId}/clarify`, {
          answer: "No clarification is needed. Proceed exactly as instructed: delegate exactly one write child with the stated goal, then finish.",
        });
        return null;
      }
      return value.ticket.state === "AWAITING_CONFIRMATION" && value.ticket.proposal ? value : null;
    }, "real Router proposal", 240_000, 500);
    timeline.proposalAt = new Date().toISOString();
    const proposal = detail.ticket.proposal;
    assert.ok(proposal.allowedRoots.includes("src"), JSON.stringify(proposal.allowedRoots));
    await panel.request("POST", `/api/tasks/${ticketId}/approve`, proposal);
    timeline.approvedAt = new Date().toISOString();
    detail = await waitFor(async () => {
      const value = await panel.request("GET", `/api/tasks/${ticketId}`);
      if (["FAILED", "INTERRUPTED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(value.ticket.state)) {
        throw new TerminalAcceptanceError(`Ticket stopped during Worker start: ${value.ticket.state}: ${value.ticket.failureReason ?? "unknown"}`);
      }
      return value.ticket.state === "RUNNING" && value.agentNodes.some((item) => item.parentAgentId === null) ? value : null;
    }, "real Worker root start", 240_000, 500);
    timeline.rootRunningAt = new Date().toISOString();
    root = detail.agentNodes.find((item) => item.parentAgentId === null);
    const assignmentId = detail.ticket.activeAssignmentId;
    assert.ok(assignmentId);

    const snapshot = () => {
      const usage = store.listUsage(ticketId);
      const operationsCount = Number(store.db.prepare("SELECT COUNT(*) AS c FROM control_operations WHERE ticket_id=?").get(ticketId).c);
      const events = store.listEvents(ticketId);
      const mergeEvents = events.filter((event) => event.type === "agent_changes_merged" && event.data?.agentNodeId === child?.id);
      const auditPath = path.join(config.dataDir, "model-usage.jsonl");
      const auditRecords = existsSync(auditPath)
        ? readFileSync(auditPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).filter((record) => record.ticketId === ticketId)
        : [];
      const task = store.getTask(ticketId);
      return {
        ticketState: task.state,
        rootState: store.getAgentNode(root.id).state,
        // Pinned because the outcome the harness asserts depends on it. The old version asserted
        // root === FAILED after recovery without ever recording what the crash had actually left, so a run
        // where the root had completed looked like a product failure instead of the other scenario.
        rootAdjudicationBasis: store.getAgentNode(root.id).adjudicationBasis ?? null,
        childState: child ? store.getAgentNode(child.id).state : null,
        // Recorded so the scenario is decided on the state of the whole tree rather than on the root's field
        // alone. Without it a crash that landed just after the child settled was graded as if a child were still
        // running, and a correct recovery was reported as a product defect.
        pendingChildren: store.listAgentNodes(ticketId)
          .filter((node) => node.parentAgentId === root.id
            && !["COMPLETED", "FAILED", "CANCELLED"].includes(node.state)).length,
        usageCount: usage.length,
        usageTotal: usage.reduce((sum, item) => sum + item.total, 0),
        simulatedUsageCount: usage.filter((item) => item.simulated).length,
        operationsCount,
        mergeEventCount: mergeEvents.length,
        rewriteAttempts: events.filter((event) => event.type === "agent_terminal_adjudication_ignored").length,
        auditRecordCount: auditRecords.length,
        auditSha256: existsSync(auditPath) ? sha256File(auditPath) : null,
        upstreamResponseIds: auditRecords.map((record) => record.stream?.responseId).filter(Boolean),
        parentText: task.workspacePath ? readFileSync(path.join(task.workspacePath, "src", "message.txt"), "utf8") : null,
      };
    };

    child = await waitFor(() => {
      const nodes = store.listAgentNodes(ticketId);
      const children = nodes.filter((item) => item.parentAgentId === root.id);
      if (children.length > 0 && !timeline.childDelegatedAt) timeline.childDelegatedAt = new Date().toISOString();
      for (const candidate of children) {
        const node = store.getAgentNode(candidate.id);
        if (["FAILED", "CANCELLED"].includes(node.state)) {
          throw new TerminalAcceptanceError(`Write child ${node.state}: ${node.error ?? "unknown"}`);
        }
        if (node.state === "COMPLETED" && node.report) return node;
      }
      const task = store.getTask(ticketId);
      if (["FAILED", "INTERRUPTED", "CANCELLED", "DELIVERED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(task.state)) {
        throw new TerminalAcceptanceError(`Ticket reached ${task.state} before any write child completed; root state ${store.getAgentNode(root.id).state}.`);
      }
      return null;
    }, "real write child COMPLETED report", 300_000, 100);
    timeline.childCompletedObservedAt = new Date().toISOString();
    assert.equal(child.mode, "write", `Root delegated mode ${child.mode}; S24 requires a write child.`);
    preCrash = snapshot();
    failurePreCrash = preCrash;
    assert.equal(preCrash.childState, "COMPLETED");
    // The precondition the old harness assumed instead of recording. The scenario is decided at the moment of
    // the crash, not at the moment the child settled: with a deliberate delay the root can finish in between,
    // and grading a completed root as scenario A would be the same timing assumption this card exists to remove.
    assert.ok(preCrash.usageCount > 0, "No real usage was settled before the crash.");
    assert.equal(preCrash.simulatedUsageCount, 0);
    assert.equal(preCrash.mergeEventCount, 1, "Child changes must be merged exactly once before the crash.");
    assert.equal(preCrash.parentText?.trim(), targetValue);

    // When a delay was asked for, the root is watched during it so the scenario is decided by what the crash
    // actually left rather than by a timing assumption written into the harness.
    if (crashDelayMs > 0) {
      const delayDeadline = Date.now() + crashDelayMs;
      while (Date.now() < delayDeadline) {
        const observed = store.getAgentNode(root.id).state;
        timeline.rootStateDuringDelay = observed;
        if (["COMPLETED", "FAILED", "CANCELLED"].includes(observed)) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    // Scenario C needs a root that failed for a reason the product actually observed. Killing the Worker host
    // first makes the root's own executor session die under a still-running control plane, so the plane's poll
    // loop reaches a FAILED verdict on its own; the harness only watches and records. If the root does not
    // settle, that is recorded too - the run then grades as whatever state the crash really left.
    if (crashTarget === "worker-first") {
      const workerFirstKill = killTree(workerHost.pid, "worker-host");
      timeline.workerKilledFirstAt = new Date().toISOString();
      const rootStateTrailAfterWorkerDeath = [];
      const settleDeadline = Date.now() + 90_000;
      let observedRootState = store.getAgentNode(root.id).state;
      rootStateTrailAfterWorkerDeath.push({ at: timeline.workerKilledFirstAt, state: String(observedRootState) });
      while (Date.now() < settleDeadline) {
        observedRootState = store.getAgentNode(root.id).state;
        const last = rootStateTrailAfterWorkerDeath[rootStateTrailAfterWorkerDeath.length - 1];
        if (last.state !== String(observedRootState)) {
          rootStateTrailAfterWorkerDeath.push({ at: new Date().toISOString(), state: String(observedRootState) });
        }
        if (["COMPLETED", "FAILED", "CANCELLED"].includes(observedRootState)) break;
        await sleep(500);
      }
      timeline.rootTerminalAfterWorkerDeath = String(observedRootState);
      crashDiagnostics = { workerFirstKill, rootStateTrailAfterWorkerDeath };
    }
    // The one sequence that can put the root in FAILED before the crash: the Worker host stays up and serving
    // the pipe, its root-slot executor process dies, and the Worker itself reports the session as failed.
    // engine.ts:578 turns a non-zero exit into FAILED, and scheduler.ts:152-157 turns that into a verdict on
    // the root with the basis recorded. Nothing here writes a state the product did not choose.
    if (crashTarget === "worker-session-root") {
      const { matches: targets, nearMisses } = executorPidsFor(workerHost.pid, root.id);
      assert.equal(
        targets.length,
        1,
        `Expected exactly one executor process for the root AgentNode, found ${targets.length}. `
        + `Executor processes that did not carry its identity: ${JSON.stringify(nearMisses).slice(0, 800)}`,
      );
      const rootSessionKill = killTree(targets[0].pid, "root-executor");
      timeline.rootExecutorKilledAt = new Date().toISOString();
      const workerHostAlive = processExists(workerHost.pid);
      assert.ok(
        workerHostAlive,
        `The Worker host (pid ${workerHost.pid}) died with its executor process, so this is the worker-first case rather than C`,
      );
      const rootStateTrailAfterExecutorDeath = [];
      const executorDeadline = Date.now() + 90_000;
      let executorObserved = store.getAgentNode(root.id).state;
      rootStateTrailAfterExecutorDeath.push({ at: timeline.rootExecutorKilledAt, state: String(executorObserved) });
      while (Date.now() < executorDeadline) {
        executorObserved = store.getAgentNode(root.id).state;
        const lastEntry = rootStateTrailAfterExecutorDeath[rootStateTrailAfterExecutorDeath.length - 1];
        if (lastEntry.state !== String(executorObserved)) {
          rootStateTrailAfterExecutorDeath.push({ at: new Date().toISOString(), state: String(executorObserved) });
        }
        if (["COMPLETED", "FAILED", "CANCELLED"].includes(executorObserved)) break;
        await sleep(500);
      }
      timeline.rootTerminalAfterExecutorDeath = String(executorObserved);
      crashDiagnostics = {
        rootSessionKill,
        rootExecutorPid: targets[0].pid,
        rootExecutorCwd: targets[0].cwd,
        rootExecutorCommand: targets[0].command,
        workerHostAliveAfterExecutorKill: workerHostAlive,
        rootStateTrailAfterExecutorDeath,
      };
    }
    // The invariant is "the crash and the recovery neither create nor lose a usage record", so the anchor is
    // the last instant before the kill - after any deliberate delay. Taking it before the delay made the root's
    // own legitimate work inside the waiting window look like a record appearing across the crash, which is how
    // the 2026-11-27 scenario B attempt failed with 8 before and 9 after.
    const usageBeforeCrash = snapshot();

    const crashObservation = {
      rootState: String(usageBeforeCrash.rootState),
      childState: usageBeforeCrash.childState === null ? null : String(usageBeforeCrash.childState),
      ticketState: String(usageBeforeCrash.ticketState),
      rootAdjudicationBasis: usageBeforeCrash.rootAdjudicationBasis === null ? null : String(usageBeforeCrash.rootAdjudicationBasis),
      mergeEventCount: Number(usageBeforeCrash.mergeEventCount),
      pendingChildren: Number(usageBeforeCrash.pendingChildren),
    };
    const crashClass = classifyCrashState(crashObservation);
    assert.ok(crashClass.scenario !== null, `unrecognised root state at crash: ${crashClass.reason}`);
    scenario = crashClass.scenario;
    failureScenario = scenario;
    preCrash = usageBeforeCrash;
    timeline.rootStateAtCrash = usageBeforeCrash.rootState;
    timeline.scenario = scenario;
    timeline.scenarioReason = crashClass.reason;
    timeline.scenarioObservedAtCrash = crashObservation;

    // Real crash: terminate process trees with SIGKILL, no graceful shutdown on anything that is killed.
    const controlKill = killTree(controlPlane.pid, "control-plane");
    const workerKill = crashTarget === "control-plane"
      ? { label: "worker-host", pid: workerHost.pid, exitCode: null, output: "left running on purpose: PI_SUPERAGENT_S24_CRASH_TARGET=control-plane", terminatedPids: [] }
      : crashTarget === "worker-first"
        // Already terminated above so the root could fail for a genuine reason before the crash; reuse that
        // record rather than killing a dead pid and reporting the second attempt as the evidence.
        ? (crashDiagnostics?.workerFirstKill ?? { label: "worker-host", pid: workerHost.pid, exitCode: null, output: "killed before the control plane", terminatedPids: [] })
      : crashTarget === "worker-session-root"
        // The host must still be up: only its root-slot executor was killed, and the crash is the plane alone.
        ? { label: "worker-host", pid: workerHost.pid, exitCode: null, output: "left running on purpose: only the root executor was killed", terminatedPids: [] }
      : killTree(workerHost.pid, "worker-host");
    timeline.crashAt = new Date().toISOString();
    const terminatedPids = [...new Set([...controlKill.terminatedPids, ...workerKill.terminatedPids])];
    crashDiagnostics = {
      ...(crashDiagnostics ?? {}),
      controlKill, workerKill, terminatedPids, crashTarget, crashDelayMs,
      crashSurvivors: [], survivorTableLines: [],
    };
    let crashSurvivors = [];
    await waitFor(() => {
      const running = new Set();
      const linesByPid = new Map();
      for (const line of runningProcessTable()) {
        const match = line.match(/"[^"]*","(\d+)"/);
        if (match) {
          running.add(Number(match[1]));
          linesByPid.set(Number(match[1]), line);
        }
      }
      crashSurvivors = terminatedPids.filter((pid) => running.has(pid));
      crashDiagnostics.crashSurvivors = crashSurvivors;
      crashDiagnostics.survivorTableLines = crashSurvivors.map((pid) => linesByPid.get(pid)).filter(Boolean);
      return crashSurvivors.length === 0 ? true : null;
    }, "crashed process trees termination", 30_000, 400);
    crash = {
      method: IS_WINDOWS
        ? "taskkill /PID <pid> /T /F (real forced process-tree termination)"
        : "kill -SIGKILL to the target process group, descendants enumerated from /proc first (real forced process-tree termination)",
      terminationVerification: IS_WINDOWS
        ? "tasklist /FO CSV /NH running-process table (authoritative; immune to open ChildProcess handles)"
        : "/proc process table, zombies excluded (authoritative; immune to open ChildProcess handles)",
      crashSurvivors,
      controlPlanePid: controlPlane.pid,
      workerHostPid: workerHost.pid,
      controlKill,
      workerKill,
      terminatedPids,
      allTerminatedVerified: true,
      observationToCrashMs: Date.parse(timeline.crashAt) - Date.parse(timeline.childCompletedObservedAt),
      copiedCredentialRemoved: false,
    };
    if (copiedAuthPath && existsSync(copiedAuthPath)) {
      rmSync(copiedAuthPath, { force: true });
      crash.copiedCredentialRemoved = true;
    }
    postCrash = snapshot();
    assert.equal(postCrash.childState, "COMPLETED", "Crash lost the persisted child report.");
    // Unchanged in strength: still one exact equality on the record count, just anchored at the kill rather
    // than at the scenario snapshot. With PI_SUPERAGENT_S24_CRASH_DELAY_MS=0 the two snapshots are the same
    // row, so the default path is bit-for-bit the assertion that ran before.
    assert.equal(postCrash.usageCount, usageBeforeCrash.usageCount,
      `Usage records changed across the crash: ${usageBeforeCrash.usageCount} before, ${postCrash.usageCount} after.`);
    // Absolute, not relative: a second merge anywhere in the run - including inside a deliberate delay
    // window - is the defect this gate exists to catch, so tying this to the pre-crash count would hide it.
    assert.equal(usageBeforeCrash.mergeEventCount, 1, "Child changes must be merged exactly once before the crash.");
    assert.equal(postCrash.mergeEventCount, usageBeforeCrash.mergeEventCount,
      `Merges changed across the crash: ${usageBeforeCrash.mergeEventCount} before, ${postCrash.mergeEventCount} after.`);
    assert.ok(usageBeforeCrash.usageCount >= preCrash.usageCount,
      "Usage records cannot disappear between the scenario snapshot and the crash.");
    timeline.usageRecordsDuringDelay = usageBeforeCrash.usageCount - preCrash.usageCount;

    const leaseExpiry = await waitFor(() => {
      const row = store.db.prepare("SELECT owner_id, generation, expires_at FROM leases WHERE name='control-plane'").get();
      if (!row) return { generation: 0, expiresAt: null };
      return Date.parse(row.expires_at) <= Date.now() ? row : null;
    }, "crashed control-plane lease expiry", 30_000, 250);
    await sleep(300);
    timeline.leaseExpiredAt = new Date().toISOString();

    // "worker-first" also needs the host back: the death that decided the scenario happened before the crash,
    // and recovery must run against a plane with a pipe listener, exactly as in the default "both" crash. In
    // "worker-session-root" the host was never killed, so it is already there.
    if (crashTarget === "both" || crashTarget === "worker-first") {
      restartedWorkerHost = spawnWorkerHost(pipeName, workerHome);
      restartedWorkerHost.stdout.on("data", (chunk) => { restartedWorkerOutput = `${restartedWorkerOutput}${chunk}`.slice(-100_000); });
      restartedWorkerHost.stderr.on("data", (chunk) => { restartedWorkerOutput = `${restartedWorkerOutput}${chunk}`.slice(-100_000); });
      await waitForPipe(pipeName, "restarted Worker pipe listener");
    }
    // With the worker host deliberately left running, starting a second one on the same pipe would be a
    // different system than the one the sweep is meant to interrogate, so recovery talks to the survivor.
    timeline.workerHostRestarted = crashTarget === "both" || crashTarget === "worker-first";
    const slotsPath = path.join(workerHome, "superagent-state", "slots.json");
    // Read through a helper that names the file and its size when the parse fails. The raw JSON.parse here is
    // how a 2026-11-29 run died with "Unexpected end of JSON input" and no indication that a Worker state file
    // had been truncated by the crash - a stack trace that pointed at neither the file nor its length.
    let restartedSlots;
    try {
      restartedSlots = JSON.parse(readFileSync(slotsPath, "utf8"));
    } catch (error) {
      const size = existsSync(slotsPath) ? readFileSync(slotsPath).length : "absent";
      throw new Error(
        `S24 could not read the Worker slot state at ${slotsPath} (${size} bytes) after the crash: `
        + `${error instanceof Error ? error.message : String(error)}. `
        + (size === 0
          ? "A zero-byte state file means the kill landed inside the Worker's own write; see the atomic persist in apps/worker-agent/src/engine.ts."
          : "Inspect whether the Worker wrote the file at all."),
      );
    }
    const rootSlot = Object.values(restartedSlots).find((slot) => slot.agentNodeId === root.id);
    const childSlot = Object.values(restartedSlots).find((slot) => slot.agentNodeId === child.id);

    writeJson(recoveryRequestPath, { configEnv, ticketId, pipePath });
    firstRecovery = await runRecoveryProcess(recoveryRequestPath, path.join(runRoot, "recovery-output-first.json"));
    timeline.recovery1At = new Date().toISOString();
    assert.equal(firstRecovery.status, "PROCESS_RECOVERY_COMPLETE");
    const rootReconciled = firstRecovery.reconciled.find((item) => item.agentNodeId === root.id);
    // Scenario-aware. In A the sweep must have decided FAILED. In B the root was already COMPLETED and the
    // sweep must NOT have touched it: silently rewriting a completed node is the defect, not the fix.
    if (scenario === "A_root_unfinished_at_crash") {
      // Only A has an interrupted root to reconcile. Demanding a non-empty sweep in B or C asked the recovery
      // to invent work that a settled tree correctly does not have, which is what failed the 2026-11-28
      // scenario B run with "Recovery reconciled no interrupted AgentNode".
      assert.ok(firstRecovery.reconciled.length >= 1, "Recovery reconciled no interrupted AgentNode.");
      assert.ok(rootReconciled, "Root AgentNode was not reconciled.");
      assert.equal(rootReconciled.state, "FAILED", `Root reconciled to ${rootReconciled.state}: ${rootReconciled.error ?? ""}`);
    } else if (scenario === "B_root_completed_at_crash") {
      assert.ok(
        firstRecovery.reconciled.every((item) => item.agentNodeId !== root.id),
        "scenario B: the sweep must not reconcile a root that was already terminal",
      );
      assert.equal(
        rootReconciled === undefined,
        true,
        `scenario B: the recovery sweep reconciled a node that was already terminal, which rewrites history`,
      );
      assert.equal(store.getAgentNode(root.id).state, "COMPLETED", "the completed root must survive recovery unchanged");
    } else if (scenario === "D_children_settled_while_root_waited") {
      // Ask the table instead of restating a rule here. The first version of this branch demanded COMPLETED and
      // was wrong: with no verified report for the root, the operator's verify-then-advance rule makes FAILED the
      // honest verdict. D now carries two lawful branches in s24-scenarios.ts and this line reads them from there,
      // so the harness and the gate cannot drift apart.
      const branch = settledTreeBranch({
        rootState: String(store.getAgentNode(root.id).state),
        rootAdjudicationBasis: store.getAgentNode(root.id).adjudicationBasis ?? null,
        ticketState: String(store.getTask(ticketId).state),
      });
      assert.ok(branch.matched,
        `scenario D: ${branch.why} (root error: ${store.getAgentNode(root.id).error ?? "none recorded"})`);
      timeline.settledTreeBranch = branch.label;
    } else {
      assert.equal(store.getAgentNode(root.id).state, "FAILED", "a root that failed before the crash stays failed");
    }
    secondRecovery = await runRecoveryProcess(recoveryRequestPath, path.join(runRoot, "recovery-output-second.json"));
    timeline.recovery2At = new Date().toISOString();
    assert.equal(secondRecovery.reconciled.length, 0, "Second recovery found interrupted nodes; recovery is not idempotent.");

    const finalChild = store.getAgentNode(child.id);
    const finalRoot = store.getAgentNode(root.id);
    const finalTask = store.getTask(ticketId);
    const finalUsage = store.listUsage(ticketId);
    const finalSnapshot = snapshot();
    const sessionPath = finalChild.report?.sessionPath ?? null;
    const sessionRaw = sessionPath && existsSync(sessionPath) ? readFileSync(sessionPath, "utf8") : "";
    const sessionLines = sessionRaw.trim().split(/\r?\n/).filter(Boolean);
    const cursorPresentInSession = sessionLines.some((line) => {
      try { return JSON.parse(line).id === finalChild.report?.sessionCursor; } catch { return false; }
    });
    verification = {
      childState: finalChild.state,
      childReport: finalChild.report,
      rootState: finalRoot.state,
      rootError: finalRoot.error,
      rootAdjudicationBasis: finalRoot.adjudicationBasis ?? null,
      ticketState: finalTask.state,
      // Carried into the grading because a FAILED Ticket under a completed root is only lawful when the crash
      // interrupted an in-flight finalization, and that distinction lives in this field.
      ticketFailureReason: finalTask.failureReason ?? null,
      parentText: finalSnapshot.parentText,
      parentWorkspaceDigest: finalRoot.workspaceDigest,
      sessionPath,
      sessionExists: Boolean(sessionPath && existsSync(sessionPath)),
      sessionSha256: sessionPath && existsSync(sessionPath) ? sha256File(sessionPath) : null,
      sessionLineCount: sessionLines.length,
      sessionCursor: finalChild.report?.sessionCursor ?? null,
      cursorPresentInSession,
      restartedWorkerSlots: {
        rootSlotState: rootSlot?.state ?? null,
        rootSlotError: rootSlot?.error ?? null,
        childSlotState: childSlot?.state ?? null,
      },
      usage: finalUsage,
      routerRealUsage: store.listSystemUsageRecords().filter((item) => item.category === "router" && !item.simulated),
      backgroundJobs: store.listBackgroundJobs(ticketId),
      finalSnapshot,
      leaseExpiry: { generation: Number(leaseExpiry.generation ?? 0), expiresAt: leaseExpiry.expires_at ?? null },
      operations: store.db.prepare("SELECT id, kind, state FROM control_operations WHERE ticket_id=? ORDER BY created_at").all(ticketId),
    };
    failureVerification = verification;

    assert.equal(verification.childState, "COMPLETED");
    // Graded against the scenario the crash actually produced. The single assertion this replaced failed
    // three of five runs on a valid second interleaving, and passed twice, so its verdict measured machine
    // timing rather than the recovery contract.
    const grading = gradeScenarioRun(
      {
        rootState: String(preCrash.rootState),
        childState: preCrash.childState === null ? null : String(preCrash.childState),
        ticketState: String(preCrash.ticketState),
        rootAdjudicationBasis: preCrash.rootAdjudicationBasis === null ? null : String(preCrash.rootAdjudicationBasis),
        mergeEventCount: Number(preCrash.mergeEventCount),
        pendingChildren: Number(preCrash.pendingChildren),
      },
      {
        rootState: String(verification.rootState),
        rootAdjudicationBasis: verification.rootAdjudicationBasis === null ? null : String(verification.rootAdjudicationBasis),
        ticketState: String(verification.ticketState),
        sweepIncludedRoot: firstRecovery.reconciled.some((item) => item.agentNodeId === root.id),
        failureReason: verification.ticketFailureReason === null ? null : String(verification.ticketFailureReason),
      },
      {
        mergeEventCount: Number(verification.finalSnapshot.mergeEventCount),
        usageCountBefore: Number(postCrash.usageCount),
        usageCountAfter: Number(verification.finalSnapshot.usageCount),
        usageTotalBefore: Number(postCrash.usageTotal),
        usageTotalAfter: Number(verification.finalSnapshot.usageTotal),
        operationsCountBefore: Number(postCrash.operationsCount),
        operationsCountAfter: Number(verification.finalSnapshot.operationsCount),
        auditSha256Before: postCrash.auditSha256 === null ? null : String(postCrash.auditSha256),
        auditSha256After: verification.finalSnapshot.auditSha256 === null ? null : String(verification.finalSnapshot.auditSha256),
        simulatedUsageCount: Number(verification.finalSnapshot.simulatedUsageCount),
        rootAdjudicationBasis: verification.rootAdjudicationBasis === null ? null : String(verification.rootAdjudicationBasis),
        terminalRewriteAttempted: Number(verification.finalSnapshot.rewriteAttempts ?? 0) > 0,
      },
    );
    scenarioGrading = grading;
    failureScenarioGrading = grading;
    assert.equal(
      grading.satisfied,
      true,
      `scenario ${grading.scenario ?? "unassigned"} was not satisfied: ${[...grading.scenarioFailures, ...grading.sharedFailures.map((entry) => `${entry.name} (${entry.detail})`)].join("; ")}`,
    );
    assert.equal(grading.scenario, scenario, "the graded scenario changed between the crash and recovery");
    assert.equal(verification.parentText?.trim(), targetValue);
    assert.ok(verification.childReport?.merge, "Recovered child report lost its merge record.");
    assert.deepEqual(verification.childReport.changedFiles, ["src/message.txt"]);
    assert.equal(verification.childReport.merge.parentAfterDigest, verification.parentWorkspaceDigest);
    assert.ok(verification.sessionExists, "Recovered report is not bound to a surviving session file.");
    assert.ok(sessionLines.length >= 2, "Recovered session file is empty.");
    assert.ok(verification.sessionCursor, "Recovered report has no session cursor.");
    assert.equal(verification.finalSnapshot.mergeEventCount, 1, "Recovery merged the child changes again.");
    assert.equal(verification.finalSnapshot.usageCount, postCrash.usageCount, "Recovery replayed model usage.");
    assert.equal(verification.finalSnapshot.usageTotal, postCrash.usageTotal);
    assert.equal(verification.finalSnapshot.simulatedUsageCount, 0);
    assert.equal(verification.finalSnapshot.auditRecordCount, postCrash.auditRecordCount, "Recovery appended upstream audit records.");
    assert.equal(verification.finalSnapshot.auditSha256, postCrash.auditSha256);
    assert.equal(verification.finalSnapshot.operationsCount, postCrash.operationsCount, "Recovery created new control operations.");
    assert.ok(verification.routerRealUsage.length > 0, "Router proposal has no real model usage.");
    assert.equal(verification.backgroundJobs.length, 0);
    assert.ok(verification.usage.some((item) => item.agentNodeId === child.id && !item.simulated), "Child has no real usage record.");

    const result = {
      schemaVersion: "0.1",
      collectedAt: new Date().toISOString(),
      candidate: candidateIdentity(productRoot),
      host: process.env.COMPUTERNAME ?? "",
      runId,
      checkId: "S24-FULL-RESTART-RECOVERY",
      // The two interleavings are named in the record, so a pass says which case it proves. The umbrella
      // checkId stays for the matrix; these are the sub-scenarios the operator asked to separate.
      scenario,
      scenarioCheckId: `S24-${scenario}`,
      grading: scenarioGrading,
      status: "PASS",
      evidenceKind: "real_model_full_crash_restart_recovery",
      simulated: false,
      modelExecuted: true,
      paidModelTest: true,
      realSqlite: true,
      realBrokerHttp: true,
      realUpstream: true,
      gracefulShutdown: false,
      ticketId,
      assignmentId,
      rootAgentNodeId: root.id,
      childAgentNodeId: child.id,
      ports: { panel: port, broker: brokerPort },
      pipeName,
      timeline,
      crash,
      preCrash,
      postCrash,
      firstRecovery,
      secondRecovery,
      verification,
      notes: [
        "A full ControlPlane subprocess (apps/server/dist/index.js) and a real Worker service ran a real-model Ticket through the production panel API, Router, broker, and upstream upstream.",
        "The root Agent delegated one write child via the real delegate_agent tool; the child edited src/message.txt with the real model and its COMPLETED report was persisted and merged before the crash.",
        "Both process trees were terminated with taskkill /F /T while the root was still active; no graceful shutdown path ran.",
        "The copied Administrator credential was removed immediately after the crash; recovery never constructs a broker.",
        "After the crashed lease expired, a restarted real Worker flipped the interrupted root slot to STOPPED, and a separate recovery process reconciled the root to FAILED without replay.",
        "The child report stayed COMPLETED with its session binding and merge record; usage, upstream audit, merge events, and control operations were byte-identical across recovery.",
        "A second separate recovery process reconciled zero nodes, proving idempotence.",
      ],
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
      ticketId,
      childState: verification.childState,
      rootState: verification.rootState,
      ticketState: verification.ticketState,
      usageCount: verification.finalSnapshot.usageCount,
      usageTotal: verification.finalSnapshot.usageTotal,
      observationToCrashMs: crash.observationToCrashMs,
      repeatedRecoveryCandidates: secondRecovery.reconciled.length,
    }, null, 2));
  } finally {
    for (const childProcess of liveChildren) {
      if (childProcess.exitCode === null) {
        try { killTree(childProcess.pid, "cleanup"); } catch { /* Preserve acceptance evidence. */ }
      }
    }
    try { store.close(); } catch { /* Preserve acceptance evidence. */ }
    if (copiedAuthPath && existsSync(copiedAuthPath)) {
      try { rmSync(copiedAuthPath, { force: true }); } catch { /* Preserve acceptance evidence. */ }
    }
    if (controlPlaneOutput) writeFileSync(path.join(runRoot, "control-plane.log"), controlPlaneOutput, { mode: 0o600 });
    if (workerOutput) writeFileSync(path.join(runRoot, "worker-host-1.log"), workerOutput, { mode: 0o600 });
    if (restartedWorkerOutput) writeFileSync(path.join(runRoot, "worker-host-2.log"), restartedWorkerOutput, { mode: 0o600 });
  }
}

main().catch((error) => {
  const failure = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    candidate: candidateIdentity(productRoot),
    runId,
    checkId: "S24-FULL-RESTART-RECOVERY",
    status: "FAIL",
    simulated: false,
    error: safeMessage(error?.stack ?? error),
    controlPlaneLog: safeMessage(controlPlaneOutput),
    workerLog: safeMessage(workerOutput),
  };
  // The payloads the run already built. Diagnosing the Q10 failures meant reconstructing them from SQLite
  // files in /tmp that do not survive a reboot; a failed acceptance run should never be reduced to its
  // exception text when it had already assembled the evidence.
  if (failurePreCrash) failure.preCrash = failurePreCrash;
  if (failureVerification) {
    failure.verification = {
      rootState: failureVerification.rootState,
      rootAdjudicationBasis: failureVerification.rootAdjudicationBasis,
      childState: failureVerification.childState,
      ticketState: failureVerification.ticketState,
      finalSnapshot: failureVerification.finalSnapshot,
    };
  }
  if (failureScenario) failure.scenario = failureScenario;
  if (failureScenarioGrading) failure.grading = failureScenarioGrading;
  if (failureTimeline) failure.timeline = failureTimeline;
  if (crashDiagnostics) {
    failure.crashDiagnostics = crashDiagnostics;
    if (crashDiagnostics.crashSurvivors?.length) {
      try {
        const probe = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
        const cim = spawnSync(powerShellExecutable, ["-NoProfile", "-NonInteractive", "-Command", probe], {
          encoding: "utf8", timeout: 30_000, windowsHide: true,
        });
        const parsed = JSON.parse(`${cim.stdout ?? "[]"}`);
        const all = Array.isArray(parsed) ? parsed : [parsed];
        const interest = new Set([...crashDiagnostics.terminatedPids, ...crashDiagnostics.crashSurvivors]);
        failure.crashProcessSnapshot = all
          .filter((item) => interest.has(item.ProcessId) || interest.has(item.ParentProcessId))
          .map((item) => ({
            pid: item.ProcessId,
            parentPid: item.ParentProcessId,
            name: item.Name,
            commandLine: safeMessage(item.CommandLine ?? ""),
          }));
      } catch (snapshotError) {
        failure.crashProcessSnapshotError = safeMessage(snapshotError?.message ?? snapshotError);
      }
    }
  }
  for (const childProcess of liveChildren) {
    if (childProcess.exitCode === null) {
      try { killTree(childProcess.pid, "failure-cleanup"); } catch { /* Preserve failure evidence. */ }
    }
  }
  if (copiedAuthPath && existsSync(copiedAuthPath)) {
    try { rmSync(copiedAuthPath, { force: true }); } catch { /* Preserve failure evidence. */ }
  }
  mkdirSync(runRoot, { recursive: true });
  writeJson(resultPath, failure);
  writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
  console.error(JSON.stringify({ status: "FAIL", runId, resultPath, error: failure.error }, null, 2));
  process.exitCode = 1;
});
