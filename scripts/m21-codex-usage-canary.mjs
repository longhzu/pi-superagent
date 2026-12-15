import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import {
  CONTROL_PROTOCOL_VERSION,
  createMandate,
} from "../packages/contracts/dist/index.js";
import { AgentSupervisor } from "../apps/server/dist/agents/agent-supervisor.js";
import { loadConfig } from "../apps/server/dist/config.js";
import { profileSnapshot } from "../apps/server/dist/models/profile-registry.js";
import { Store } from "../apps/server/dist/store/store.js";
import { WorkspaceManager } from "../apps/server/dist/workspace/workspace-manager.js";
import { WorkerEngine } from "../apps/worker-agent/dist/engine.js";
import { OperationStore } from "../apps/worker-agent/dist/protocol.js";

if (process.platform !== "win32") throw new Error("The Codex usage canary requires Windows.");

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const codexCliPath = process.env.PI_SUPERAGENT_CODEX_CLI
  ?? "C:\\Users\\Administrator\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
const codexHomePath = process.env.PI_SUPERAGENT_CODEX_HOME_SOURCE ?? "C:\\Users\\Administrator\\.codex";
const powerShellExecutable = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const stamp = new Date().toISOString().replaceAll(":", "").replaceAll(".", "");
const artifactRoot = path.join(root, "artifacts", "deploy-20261121");
const runRoot = mkdtempSync(path.join(tmpdir(), "pi-superagent-codex-usage-"));
const sourceRoot = path.join(runRoot, "source");
const fixtureHome = path.join(runRoot, "fixture-home");
const workerHome = path.join(runRoot, "worker-home");
const projectsPath = path.join(runRoot, "projects.yaml");
mkdirSync(path.join(sourceRoot, "src"), { recursive: true });
mkdirSync(workerHome, { recursive: true });
mkdirSync(artifactRoot, { recursive: true });
writeFileSync(path.join(sourceRoot, "src", "input.txt"), "Codex usage canary input.\n", "utf8");

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    ...options,
  }).trim();
}

function codexVersion() {
  const extension = path.extname(codexCliPath).toLowerCase();
  const command = extension === ".ps1"
    ? powerShellExecutable
    : extension === ".js" || extension === ".mjs" || extension === ".cjs"
      ? process.execPath
      : codexCliPath;
  const args = extension === ".ps1"
    ? [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", codexCliPath, "--version",
    ]
    : extension === ".js" || extension === ".mjs" || extension === ".cjs"
      ? [codexCliPath, "--version"]
      : ["--version"];
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || "Codex version probe failed.");
  return (result.stdout ?? "").trim();
}

run("git", ["init"], { cwd: sourceRoot });
run("git", ["config", "user.name", "M21UsageCanary"], { cwd: sourceRoot });
run("git", ["config", "user.email", "m21-usage@localhost"], { cwd: sourceRoot });
run("git", ["add", "src/input.txt"], { cwd: sourceRoot });
run("git", ["commit", "-m", "base"], { cwd: sourceRoot });
const baseCommit = run("git", ["rev-parse", "HEAD"], { cwd: sourceRoot });

const project = {
  id: "codex-usage-canary",
  name: "Codex usage canary",
  sourcePath: sourceRoot,
  policyVersion: "m21-codex-usage-v1",
  allowedRoots: ["src"],
  commands: [],
  activeMinutes: 30,
  repairRounds: 1,
  tokenLimit: 200000,
};
writeFileSync(projectsPath, stringify({ schemaVersion: "0.1", projects: [project] }), "utf8");

const config = loadConfig({
  rootDir: root,
  env: {
    ...process.env,
    PI_SUPERAGENT_HOME: fixtureHome,
    PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_AGENT_PROFILES: path.join(root, "config", "agent-profiles.json"),
    PI_SUPERAGENT_ROOT_PROFILE: "codex-gpt-6-astra-standard",
    PI_SUPERAGENT_DELEGATE_PROFILE: "codex-gpt-6-astra-standard",
    PI_SUPERAGENT_REVIEWER_PROFILE: "pi-legacy-reviewer",
    PI_SUPERAGENT_CODEX_CLI: codexCliPath,
    PI_SUPERAGENT_CODEX_HOME: codexHomePath,
    PI_SUPERAGENT_WORKER_HOME: workerHome,
    PI_SUPERAGENT_NODE: process.execPath,
    PI_SUPERAGENT_POWERSHELL: powerShellExecutable,
  },
});
const profile = profileSnapshot(config.defaultRootProfile);
const store = new Store(path.join(config.dataDir, "control.db"));
const engine = new WorkerEngine(workerHome, new OperationStore(workerHome));
const workspaces = new WorkspaceManager(config);
const worker = {
  prepare: async (input) => await engine.handle({ ...input, schemaVersion: CONTROL_PROTOCOL_VERSION, type: "prepare" }),
  start: async (input) => await engine.handle({ ...input, schemaVersion: CONTROL_PROTOCOL_VERSION, type: "start" }),
  status: async (input) => await engine.handle({ ...input, operationId: input.operationId ?? randomUUID(), schemaVersion: CONTROL_PROTOCOL_VERSION, type: "status" }),
  stop: async (input) => await engine.handle({ ...input, schemaVersion: CONTROL_PROTOCOL_VERSION, type: "stop" }),
};
const broker = {
  issueToken: () => ({ token: `canary-${randomUUID()}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
  revokeAgent: () => {},
  revokeTicket: () => {},
};
const supervisor = new AgentSupervisor(config, store, worker, broker, workspaces, 1);

const report = {
  schemaVersion: "1",
  stage: "M2.1-C2",
  kind: "REAL_CODEX_USAGE_METERING_CANARY",
  status: "INCOMPLETE",
  simulated: false,
  isolated: true,
  startedAt: new Date().toISOString(),
  host: process.env.COMPUTERNAME ?? "unknown",
  codex: {
    cliPath: codexCliPath,
    cliSha256: createHash("sha256").update(readFileSync(codexCliPath)).digest("hex"),
    version: codexVersion(),
    profile,
  },
  ticketId: null,
  assignmentId: null,
  agentNodeId: null,
  workerStatus: null,
  agentReport: null,
  databaseUsage: null,
  idempotency: null,
  workspace: null,
  cleanup: null,
  error: null,
};

let ticket = null;
let assignment = null;
let agent = null;
let prepared = null;
let mandate = null;

try {
  store.setFeatureFlag("heterogeneousExecutors", true);
  store.setFeatureFlag("codexExecutor", true);
  const sourceEvent = {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: project.id,
    receivedAt: new Date().toISOString(),
    actor: { id: "M21UsageCanary", displayName: "M21 usage canary" },
    requestText: "Run one bounded real Codex write and bind its trusted usage.",
    metadata: { canary: "codex-usage" },
  };
  ticket = store.receiveEvent(sourceEvent);
  const proposal = {
    goal: sourceEvent.requestText,
    audience: "Acceptance operator",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: [],
    acceptance: [{ id: "A1", text: "The bounded result and trusted usage are persisted.", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Execute", "Meter", "Complete"],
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
    commands: [],
    acceptance: proposal.acceptance,
    baseCommit,
    policyVersion: project.policyVersion,
    budget: {
      activeMinutes: 30,
      repairRounds: 1,
      tokenLimit: 200000,
      roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 },
    },
    model: { provider: "upstream", name: "gpt-6-astra" },
    remoteWrite: false,
    productionAccess: false,
  };
  mandate = createMandate({
    mandateId: randomUUID(),
    contract,
    confirmedBy: "M21UsageCanary",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
  store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.updateAssignment(assignment.id, { state: "RUNNING" });
  store.openBudgetSegment(ticket.id, assignment.id);
  prepared = await workspaces.prepare(mandate, config.projects[0]);
  store.updateTask(ticket.id, { workspacePath: prepared.workspacePath });
  store.updateAssignment(assignment.id, { workspaceDigest: prepared.workspaceDigest });
  agent = store.createAgentNode({
    ticketId: ticket.id,
    parentAgentId: null,
    parentAssignmentId: assignment.id,
    workerSlot: "worker-1",
    mode: "write",
    executor: profile.executorKind,
    profileId: profile.profileId,
    profile,
    depth: 0,
    leaseGeneration: assignment.leaseGeneration,
    goal: contract.goal,
    allowedRoots: ["src"],
  });
  store.updateAgentNode(agent.id, {
    state: "RUNNING",
    workspacePath: prepared.workspacePath,
    workspaceDigest: prepared.workspaceDigest,
    baselineHead: baseCommit,
  });

  const binding = {
    ticketId: ticket.id,
    assignmentId: assignment.id,
    leaseGeneration: assignment.leaseGeneration,
    workerSlot: "worker-1",
    agentNodeId: agent.id,
    agentMode: "worker",
    agentRole: "standard",
    executor: "codex",
    profileId: profile.profileId,
    profile,
    allowedRoots: ["src"],
    workspacePath: prepared.workspacePath,
    mandatePath: prepared.mandatePath,
    commandRuntimePath: prepared.runtimePath,
  };
  await worker.prepare({ ...binding, operationId: randomUUID(), workspaceDigest: prepared.workspaceDigest });
  await worker.start({
    ...binding,
    operationId: randomUUID(),
    approvalHash: mandate.approvalHash,
    brokerToken: `m21-usage-${randomUUID()}`,
    brokerPort: 4318,
    soulPath: config.soulPath,
    gateExtensionPath: config.gateExtensionPath,
    piCliPath: config.piCliPath,
    nodeExecutable: config.nodeExecutable,
    powerShellExecutable: config.powerShellExecutable,
    workerHome,
    workerEnvironment: config.workerEnvironment,
    codexCliPath,
    codexHomePath,
    prompt: [
      "This is an isolated acceptance run. Perform the requested file write now.",
      "Create or replace src/codex-usage-result.txt with exactly these two lines:",
      "M2.1-C2-CODEX-USAGE-OK",
      "REAL_CODEX_EXECUTOR",
      "Modify no other file. Do not access the network, credentials, or production.",
      "After writing the file, report the path in one short English line.",
    ].join("\n"),
  });

  const deadline = Date.now() + 300_000;
  let workerStatus = null;
  while (Date.now() < deadline) {
    workerStatus = await worker.status({
      ticketId: ticket.id,
      assignmentId: assignment.id,
      leaseGeneration: assignment.leaseGeneration,
      workerSlot: "worker-1",
    });
    if (["COMPLETED", "FAILED", "STOPPED"].includes(workerStatus.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(workerStatus, "Codex WorkerStatus was not observed.");
  assert.equal(workerStatus.state, "COMPLETED", workerStatus.error ?? `Codex ended in ${workerStatus.state}`);
  assert.deepEqual(
    Object.keys(workerStatus.executorUsage ?? {}).sort(),
    ["cachedInputTokens", "inputTokens", "outputTokens", "reasoningOutputTokens"],
  );
  assert.ok(workerStatus.executorUsage.inputTokens > 0, "Codex returned zero input tokens.");
  assert.ok(workerStatus.executorUsage.cachedInputTokens >= 0, "Codex returned invalid cached tokens.");
  assert.ok(workerStatus.executorUsage.outputTokens > 0, "Codex returned zero output tokens.");
  assert.ok(workerStatus.executorUsage.reasoningOutputTokens >= 0, "Codex returned invalid reasoning tokens.");
  report.workerStatus = {
    state: workerStatus.state,
    executor: workerStatus.executor,
    profileId: workerStatus.profileId,
    executorUsage: workerStatus.executorUsage,
    assistantText: workerStatus.assistantText,
  };

  const completed = await supervisor.refreshAgent(agent.id);
  assert.equal(completed.state, "COMPLETED", completed.error ?? `Agent ended in ${completed.state}`);
  assert.ok(completed.report, "Completed AgentReport is missing.");
  const expectedUsage = {
    input: workerStatus.executorUsage.inputTokens - workerStatus.executorUsage.cachedInputTokens,
    output: workerStatus.executorUsage.outputTokens,
    cacheRead: workerStatus.executorUsage.cachedInputTokens,
    cacheWrite: 0,
    total: workerStatus.executorUsage.inputTokens + workerStatus.executorUsage.outputTokens,
  };
  assert.deepEqual(completed.report.usage, expectedUsage);
  const usageRecords = store.listUsage(ticket.id).filter((record) => record.agentNodeId === agent.id);
  assert.equal(usageRecords.length, 1, "Codex usage was not recorded exactly once.");
  const usageRecord = usageRecords[0];
  assert.equal(usageRecord.requestId, `executor:${agent.id}`);
  assert.equal(usageRecord.attempt, 1);
  assert.equal(usageRecord.simulated, false);
  assert.deepEqual({
    input: usageRecord.input,
    output: usageRecord.output,
    cacheRead: usageRecord.cacheRead,
    cacheWrite: usageRecord.cacheWrite,
    total: usageRecord.total,
  }, expectedUsage);

  const resultPath = path.join(prepared.workspacePath, "src", "codex-usage-result.txt");
  assert.ok(existsSync(resultPath), "Codex did not create the bounded result file.");
  const resultText = readFileSync(resultPath, "utf8");
  assert.match(resultText, /M2\.1-C2-CODEX-USAGE-OK/);
  assert.match(resultText, /REAL_CODEX_EXECUTOR/);
  assert.equal(existsSync(path.join(workerHome, "codex-runtime", agent.id)), false);

  await supervisor.refreshAgent(agent.id);
  const refreshedRecords = store.listUsage(ticket.id).filter((record) => record.agentNodeId === agent.id);
  assert.equal(refreshedRecords.length, 1, "Repeated status refresh duplicated Codex usage.");

  report.ticketId = ticket.id;
  report.assignmentId = assignment.id;
  report.agentNodeId = agent.id;
  report.agentReport = {
    state: completed.state,
    executor: completed.executor,
    profileId: completed.profileId,
    changedFiles: completed.report.changedFiles,
    usage: completed.report.usage,
    workspaceDigest: completed.report.workspaceDigest,
  };
  report.databaseUsage = {
    count: usageRecords.length,
    requestId: usageRecord.requestId,
    attempt: usageRecord.attempt,
    simulated: usageRecord.simulated,
    usage: expectedUsage,
  };
  report.idempotency = {
    refreshCount: 2,
    recordCountAfterRefresh: refreshedRecords.length,
    pass: refreshedRecords.length === 1,
  };
  report.workspace = {
    resultPath,
    resultText,
    resultSha256: createHash("sha256").update(resultText).digest("hex"),
  };
  report.status = "PASS";
  report.completedAt = new Date().toISOString();
} catch (error) {
  report.error = String(error instanceof Error ? error.stack ?? error.message : error).slice(0, 6000);
  report.completedAt = new Date().toISOString();
  if (ticket && assignment) {
    try {
      await worker.stop({
        operationId: randomUUID(),
        ticketId: ticket.id,
        assignmentId: assignment.id,
        leaseGeneration: assignment.leaseGeneration,
        workerSlot: "worker-1",
      });
    } catch {
      // The original failure remains authoritative.
    }
  }
} finally {
  let cleanupError = null;
  try {
    store.close();
  } catch (error) {
    cleanupError = error instanceof Error ? error.message : String(error);
  }
  try {
    rmSync(runRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    cleanupError = [cleanupError, error instanceof Error ? error.message : String(error)].filter(Boolean).join(" | ");
  }
  report.cleanup = {
    runRoot,
    removed: !existsSync(runRoot),
    error: cleanupError,
  };
  if (report.status === "PASS" && !report.cleanup.removed) {
    report.status = "FAIL";
    report.error = `Isolated canary cleanup failed: ${cleanupError ?? "directory remains"}`;
  }
  const evidencePath = path.join(artifactRoot, `m21-c-codex-usage-canary-${stamp}.json`);
  const evidenceText = `${JSON.stringify(report, null, 2)}\n`;
  writeFileSync(evidencePath, evidenceText, "utf8");
  writeFileSync(`${evidencePath}.sha256`, `${createHash("sha256").update(evidenceText).digest("hex")}\n`, "utf8");
  console.log(JSON.stringify({
    status: report.status,
    evidencePath,
    evidenceSha256: createHash("sha256").update(evidenceText).digest("hex"),
    workerUsage: report.workerStatus?.executorUsage ?? null,
    reportUsage: report.agentReport?.usage ?? null,
    databaseUsage: report.databaseUsage,
    idempotency: report.idempotency,
    error: report.error,
  }, null, 2));
}

if (report.status !== "PASS") process.exitCode = 1;
