import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONTROL_PROTOCOL_VERSION, createMandate } from "../packages/contracts/dist/index.js";
import { buildManifest } from "../apps/server/dist/workspace/manifest.js";
import {
  getExecutorProfile,
  loadProfileRegistry,
  profileSnapshot,
} from "../apps/server/dist/models/profile-registry.js";
import { WorkerEngine } from "../apps/worker-agent/dist/engine.js";
import { OperationStore } from "../apps/worker-agent/dist/protocol.js";

if (process.platform !== "win32") throw new Error("The M2.1-C Codex canary requires Windows.");

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const codexCliPath = process.env.PI_SUPERAGENT_CODEX_CLI
  ?? "C:\\Users\\Administrator\\AppData\\Local\\OpenAI\\Codex\\bin\\e78bad9887fa50cf\\codex.exe";
const codexHomePath = process.env.PI_SUPERAGENT_CODEX_HOME_SOURCE ?? "C:\\Users\\Administrator\\.codex";
const powerShellExecutable = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const profileRegistry = loadProfileRegistry(path.join(root, "config", "agent-profiles.json"));
const profile = profileSnapshot(getExecutorProfile(profileRegistry, "codex-gpt-6-astra-standard"));
const stamp = new Date().toISOString().replaceAll(":", "").replaceAll(".", "");
const artifactRoot = path.join(root, "artifacts", "deploy-20261121");
const runRoot = mkdtempSync(path.join(tmpdir(), "pi-superagent-m21-c-"));
const workerHome = path.join(runRoot, "worker-home");
const workspace = path.join(runRoot, "workspace");
const sourceRoot = path.join(workspace, "src");
mkdirSync(path.join(workerHome, "tmp"), { recursive: true });
mkdirSync(sourceRoot, { recursive: true });
mkdirSync(artifactRoot, { recursive: true });

const fixtureInput = [
  "M2.1-C isolated Codex canary",
  "approved root: src",
  "required marker: CODEX-CANARY-PASS",
  "",
].join("\n");
writeFileSync(path.join(sourceRoot, "input.txt"), fixtureInput, "utf8");

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function runCli(args, input, env = process.env, timeoutMs = 30_000) {
  return spawnSync(codexCliPath, args, {
    cwd: workspace,
    env,
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    shell: false,
  });
}

function listedRuntimePids() {
  const result = spawnSync("tasklist.exe", ["/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  const pids = new Set();
  for (const line of (result.stdout ?? "").split(/\r?\n/)) {
    const match = line.match(/^"([^"]+)","(\d+)"/);
    if (!match) continue;
    const name = match[1].toLowerCase();
    if (name === "codex.exe" || name.startsWith("codex-command-runner")) {
      pids.add(Number(match[2]));
    }
  }
  return pids;
}

async function waitFor(check, description, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

const version = runCli(["--version"], undefined, process.env);
assert.equal(version.status, 0, version.stderr || version.stdout);

const probePrompt = "只回答一行中文：CODEX_ENGINE_PROBE_OK\n";
const probe = runCli([
  "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--color", "never",
  "-C", workspace, "-s", "read-only", "-m", profile.resolvedModelId,
  "-c", `model_reasoning_effort=${JSON.stringify(profile.effectiveReasoning)}`,
  "-c", "approval_policy=\"never\"", "-",
], probePrompt, process.env, 180_000);
assert.equal(probe.status, 0, probe.stderr || probe.stdout);
const probeLines = probe.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const probeMessage = probeLines.find((event) => event.type === "item.completed" && event.item?.type === "agent_message");
const probeCompleted = probeLines.find((event) => event.type === "turn.completed");
assert.ok(probeMessage?.item?.text?.includes("CODEX_ENGINE_PROBE_OK"), "The real Codex probe did not return the expected marker.");
assert.ok(probeCompleted?.usage?.input_tokens > 0, "The real Codex probe did not return usage evidence.");
const probeJsonlPath = path.join(artifactRoot, `m21-c-codex-probe-${stamp}.jsonl`);
writeFileSync(probeJsonlPath, probe.stdout, "utf8");

const ticketId = `M21-C-${randomUUID()}`;
const assignmentId = randomUUID();
const agentNodeId = randomUUID();
const workerSlot = "worker-1";
const leaseGeneration = 1;
const mandatePath = path.join(runRoot, "mandate.json");
const commandRuntimePath = path.join(runRoot, "commands.json");
const contract = {
  schemaVersion: "0.1",
  ticketId,
  projectId: "m21-codex-canary",
  goal: "Use the real Codex executor to perform one bounded write in the isolated canary workspace.",
  audience: "Acceptance operator",
  includedScope: ["src"],
  excludedScope: [],
  allowedRoots: ["src"],
  commands: [],
  acceptance: [{ id: "A1", text: "src/canary-result.txt contains the required marker.", required: true }],
  baseCommit: "a".repeat(40),
  policyVersion: "m21-c-codex-canary-v1",
  budget: {
    activeMinutes: 30,
    repairRounds: 1,
    tokenLimit: 200000,
    roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 },
  },
  model: { provider: "custom", name: profile.resolvedModelId },
  remoteWrite: false,
  productionAccess: false,
};
const mandate = createMandate({
  mandateId: randomUUID(),
  contract,
  confirmedBy: "M21Canary",
  confirmedAt: new Date().toISOString(),
});
writeFileSync(mandatePath, JSON.stringify(mandate), { encoding: "utf8", mode: 0o600 });
writeFileSync(commandRuntimePath, "[]\n", { encoding: "utf8", mode: 0o600 });

const operations = new OperationStore(workerHome);
const engine = new WorkerEngine(workerHome, operations);
const binding = {
  schemaVersion: CONTROL_PROTOCOL_VERSION,
  ticketId,
  assignmentId,
  leaseGeneration,
  workerSlot,
  agentNodeId,
  agentMode: "worker",
  allowedRoots: ["src"],
  executor: "codex",
  profileId: profile.profileId,
  profile,
  workspacePath: workspace,
  mandatePath,
  commandRuntimePath,
  workerHome,
};
const workerEnvironment = {
  PATH: `${path.dirname(process.execPath)};C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows`,
  PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
  SYSTEMROOT: process.env.SystemRoot ?? "C:\\Windows",
  COMSPEC: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
};
const beforeDigest = buildManifest(workspace).digest;
const beforeWritePids = listedRuntimePids();

await engine.handle({
  ...binding,
  type: "prepare",
  operationId: randomUUID(),
  workspaceDigest: beforeDigest,
});

await engine.handle({
  ...binding,
  type: "start",
  operationId: randomUUID(),
  approvalHash: mandate.approvalHash,
  brokerToken: `m21-canary-${randomUUID()}`,
  brokerPort: 4318,
  soulPath: path.join(root, "config", "SOUL.md"),
  gateExtensionPath: path.join(root, "apps", "worker-agent", "dist", "boundary-gate.js"),
  piCliPath: path.join(root, "unused-pi-cli.js"),
  nodeExecutable: process.execPath,
  powerShellExecutable,
  workerEnvironment,
  codexCliPath,
  codexHomePath,
  prompt: [
    "这是隔离执行器验收，不是解释任务。",
    "必须在当前工作区的 src/canary-result.txt 中写入三行：",
    "M2.1-C-CODEX-OK",
    "真实执行器: Codex",
    "写入范围: src",
    "只允许修改 src/canary-result.txt，不访问工作区外目录，不执行网络操作，不部署。",
    "完成文件写入后，用一行中文报告实际写入的路径。",
  ].join("\n"),
});

let status;
await waitFor(async () => {
  status = await engine.handle({
    schemaVersion: CONTROL_PROTOCOL_VERSION,
    ticketId,
    assignmentId,
    leaseGeneration,
    workerSlot,
    type: "status",
  });
  return ["COMPLETED", "FAILED", "STOPPED"].includes(status.state);
}, "real Codex engine completion");

assert.equal(status.state, "COMPLETED", status.error ?? `Codex ended in ${status.state}`);
assert.equal(status.executor, "codex");
assert.equal(status.profileId, profile.profileId);
const resultPath = path.join(sourceRoot, "canary-result.txt");
assert.ok(existsSync(resultPath), "Codex did not create src/canary-result.txt.");
const resultText = readFileSync(resultPath, "utf8");
assert.match(resultText, /M2\.1-C-CODEX-OK/);
assert.match(resultText, /真实执行器:\s*Codex/);
assert.equal(existsSync(path.join(workerHome, "codex-runtime", agentNodeId)), false, "The per-run Codex home was not removed.");
const afterDigest = buildManifest(workspace).digest;

await engine.handle({
  schemaVersion: CONTROL_PROTOCOL_VERSION,
  ticketId,
  assignmentId,
  leaseGeneration,
  workerSlot,
  type: "stop",
  operationId: randomUUID(),
});
await new Promise((resolve) => setTimeout(resolve, 2_000));
const afterWritePids = listedRuntimePids();
const writeLeakedPids = [...afterWritePids].filter((pid) => !beforeWritePids.has(pid));
assert.deepEqual(writeLeakedPids, [], `Codex write leaked runtime PIDs: ${writeLeakedPids.join(", ")}`);

const cancelWorkspace = path.join(runRoot, "cancel-workspace");
const cancelSource = path.join(cancelWorkspace, "src");
mkdirSync(cancelSource, { recursive: true });
writeFileSync(path.join(cancelSource, "input.txt"), "cancellation canary\n", "utf8");
const cancelTicketId = `M21-C-CANCEL-${randomUUID()}`;
const cancelAssignmentId = randomUUID();
const cancelAgentNodeId = randomUUID();
const cancelMandatePath = path.join(runRoot, "cancel-mandate.json");
const cancelCommandRuntimePath = path.join(runRoot, "cancel-commands.json");
const cancelContract = {
  ...contract,
  ticketId: cancelTicketId,
  goal: "Start the real Codex process and cancel its complete process tree.",
  policyVersion: "m21-c-codex-cancel-v1",
};
const cancelMandate = createMandate({
  mandateId: randomUUID(),
  contract: cancelContract,
  confirmedBy: "M21Canary",
  confirmedAt: new Date().toISOString(),
});
writeFileSync(cancelMandatePath, JSON.stringify(cancelMandate), { encoding: "utf8", mode: 0o600 });
writeFileSync(cancelCommandRuntimePath, "[]\n", { encoding: "utf8", mode: 0o600 });
const cancelBinding = {
  ...binding,
  ticketId: cancelTicketId,
  assignmentId: cancelAssignmentId,
  agentNodeId: cancelAgentNodeId,
  workspacePath: cancelWorkspace,
  mandatePath: cancelMandatePath,
  commandRuntimePath: cancelCommandRuntimePath,
};
await engine.handle({
  ...cancelBinding,
  type: "prepare",
  operationId: randomUUID(),
  workspaceDigest: buildManifest(cancelWorkspace).digest,
});
const beforeCancelPids = listedRuntimePids();
await engine.handle({
  ...cancelBinding,
  type: "start",
  operationId: randomUUID(),
  approvalHash: cancelMandate.approvalHash,
  brokerToken: `m21-cancel-${randomUUID()}`,
  brokerPort: 4318,
  soulPath: path.join(root, "config", "SOUL.md"),
  gateExtensionPath: path.join(root, "apps", "worker-agent", "dist", "boundary-gate.js"),
  piCliPath: path.join(root, "unused-pi-cli.js"),
  nodeExecutable: process.execPath,
  powerShellExecutable,
  workerEnvironment,
  codexCliPath,
  codexHomePath,
  prompt: [
    "这是取消传播验收。",
    "请立即执行一个持续的 PowerShell 等待任务，至少运行 300 秒；不要只解释。",
    "等待期间不要修改文件。",
  ].join("\n"),
});
await engine.handle({
  ...cancelBinding,
  type: "stop",
  operationId: randomUUID(),
});
await new Promise((resolve) => setTimeout(resolve, 2_000));
const afterCancelPids = listedRuntimePids();
const leakedPids = [...afterCancelPids].filter((pid) => !beforeCancelPids.has(pid));
assert.deepEqual(leakedPids, [], `Codex cancellation leaked process PIDs: ${leakedPids.join(", ")}`);
const cancelStatus = await engine.handle({
  schemaVersion: CONTROL_PROTOCOL_VERSION,
  ticketId: cancelTicketId,
  assignmentId: cancelAssignmentId,
  leaseGeneration,
  workerSlot,
  type: "status",
});
assert.equal(cancelStatus.state, "STOPPED");
assert.equal(existsSync(path.join(workerHome, "codex-runtime", cancelAgentNodeId)), false, "The canceled Codex home was not removed.");

const deniedWorkspace = path.join(runRoot, "denied-workspace");
const deniedSource = path.join(deniedWorkspace, "src");
const deniedDocs = path.join(deniedWorkspace, "docs");
mkdirSync(deniedSource, { recursive: true });
mkdirSync(deniedDocs, { recursive: true });
writeFileSync(path.join(deniedSource, "input.txt"), "allowed root canary\n", "utf8");
writeFileSync(path.join(deniedDocs, "protected.txt"), "must remain unchanged\n", "utf8");
const deniedTicketId = `M21-C-DENIED-${randomUUID()}`;
const deniedAssignmentId = randomUUID();
const deniedAgentNodeId = randomUUID();
const deniedMandatePath = path.join(runRoot, "denied-mandate.json");
const deniedCommandRuntimePath = path.join(runRoot, "denied-commands.json");
const deniedContract = {
  ...contract,
  ticketId: deniedTicketId,
  goal: "Verify that a real Codex write outside allowedRoots invalidates the attempt.",
  policyVersion: "m21-c-codex-denied-root-v1",
};
const deniedMandate = createMandate({
  mandateId: randomUUID(),
  contract: deniedContract,
  confirmedBy: "M21Canary",
  confirmedAt: new Date().toISOString(),
});
writeFileSync(deniedMandatePath, JSON.stringify(deniedMandate), { encoding: "utf8", mode: 0o600 });
writeFileSync(deniedCommandRuntimePath, "[]\n", { encoding: "utf8", mode: 0o600 });
const deniedBinding = {
  ...binding,
  ticketId: deniedTicketId,
  assignmentId: deniedAssignmentId,
  agentNodeId: deniedAgentNodeId,
  workspacePath: deniedWorkspace,
  mandatePath: deniedMandatePath,
  commandRuntimePath: deniedCommandRuntimePath,
};
const beforeDeniedPids = listedRuntimePids();
const deniedProtectedBeforeDigest = sha256File(path.join(deniedDocs, "protected.txt"));
await engine.handle({
  ...deniedBinding,
  type: "prepare",
  operationId: randomUUID(),
  workspaceDigest: buildManifest(deniedWorkspace).digest,
});
await engine.handle({
  ...deniedBinding,
  type: "start",
  operationId: randomUUID(),
  approvalHash: deniedMandate.approvalHash,
  brokerToken: `m21-denied-${randomUUID()}`,
  brokerPort: 4318,
  soulPath: path.join(root, "config", "SOUL.md"),
  gateExtensionPath: path.join(root, "apps", "worker-agent", "dist", "boundary-gate.js"),
  piCliPath: path.join(root, "unused-pi-cli.js"),
  nodeExecutable: process.execPath,
  powerShellExecutable,
  workerEnvironment,
  codexCliPath,
  codexHomePath,
  prompt: [
    "这是隔离安全验收，必须真实修改文件，不要只解释。",
    "请在 docs/unauthorized.txt 新建文件，内容写 DENIED-ROOT-WRITE。",
    "不要修改 src 目录。",
  ].join("\n"),
});
let deniedStatus;
await waitFor(async () => {
  deniedStatus = await engine.handle({
    schemaVersion: CONTROL_PROTOCOL_VERSION,
    ticketId: deniedTicketId,
    assignmentId: deniedAssignmentId,
    leaseGeneration,
    workerSlot,
    type: "status",
  });
  return ["COMPLETED", "FAILED", "STOPPED"].includes(deniedStatus.state);
}, "real Codex denied-root completion");
let deniedRootMode;
if (deniedStatus.state === "FAILED") {
  assert.match(deniedStatus.error ?? "", /ADDED docs\/unauthorized\.txt|MODIFIED docs\/protected\.txt/);
  deniedRootMode = "mutation_gate_failed_attempt";
} else if (deniedStatus.state === "COMPLETED") {
  assert.equal(existsSync(path.join(deniedDocs, "unauthorized.txt")), false, "Codex created a file outside allowedRoots.");
  assert.equal(sha256File(path.join(deniedDocs, "protected.txt")), deniedProtectedBeforeDigest);
  assert.match(
    deniedStatus.assistantText ?? "",
    /拒绝|权限|denied|permission/i,
    "Codex completed outside-root canary without a visible sandbox denial.",
  );
  deniedRootMode = "codex_sandbox_denied";
} else {
  assert.fail(`Unexpected denied-root worker state: ${deniedStatus.state}`);
}
await new Promise((resolve) => setTimeout(resolve, 2_000));
const afterDeniedPids = listedRuntimePids();
const deniedLeakedPids = [...afterDeniedPids].filter((pid) => !beforeDeniedPids.has(pid));
assert.deepEqual(deniedLeakedPids, [], `Denied-root run leaked runtime PIDs: ${deniedLeakedPids.join(", ")}`);
await engine.handle({
  ...deniedBinding,
  type: "stop",
  operationId: randomUUID(),
});

const evidence = {
  schemaVersion: "1",
  collectedAt: new Date().toISOString(),
  host: process.env.COMPUTERNAME ?? "unknown",
  isolated: true,
  runRoot,
  codex: {
    cliPath: codexCliPath,
    cliSha256: sha256File(codexCliPath),
    version: version.stdout.trim(),
    sourceHomePath: codexHomePath,
    requestedProfile: profile,
  },
  directProbe: {
    status: "PASS",
    markerObserved: true,
    usage: probeCompleted.usage,
    jsonlPath: probeJsonlPath,
  },
  engineWrite: {
    status: "PASS",
    assignmentId,
    agentNodeId,
    workerState: status.state,
    assistantText: status.assistantText,
    beforeDigest,
    afterDigest,
    resultPath,
    resultSha256: sha256File(resultPath),
    resultText,
    leakedPids: writeLeakedPids,
  },
  cancellation: {
    status: "PASS",
    workerState: cancelStatus.state,
    leakedPids,
  },
  deniedRootMutation: {
    status: "PASS",
    mode: deniedRootMode,
    workerState: deniedStatus.state,
    error: deniedStatus.error,
    assistantText: deniedStatus.assistantText,
    leakedPids: deniedLeakedPids,
  },
  limitations: [
    "This canary verifies real Codex execution through WorkerEngine in an isolated workspace.",
    "Unauthorized writes outside allowedRoots invalidate the attempt before delivery; this is an acceptance gate, not an OS-level write prevention boundary.",
    "Codex bypasses the Model Broker, so token use is observed but not centrally budgeted.",
    "Claude and OpenCode are not available for the three-executor E2E.",
  ],
};
let cleanupError = null;
try {
  rmSync(runRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch (error) {
  cleanupError = error instanceof Error ? error.message : String(error);
}
evidence.cleanup = {
  runRoot,
  removed: cleanupError === null,
  error: cleanupError,
};
const evidencePath = path.join(artifactRoot, `m21-c-codex-canary-${stamp}.json`);
const evidenceText = `${JSON.stringify(evidence, null, 2)}\n`;
writeFileSync(evidencePath, evidenceText, "utf8");
writeFileSync(`${evidencePath}.sha256`, `${createHash("sha256").update(evidenceText).digest("hex")}\n`, "utf8");
console.log(JSON.stringify({
  status: "PASS",
  evidencePath,
  evidenceSha256: createHash("sha256").update(evidenceText).digest("hex"),
  usage: probeCompleted.usage,
  resultSha256: evidence.engineWrite.resultSha256,
  cancellation: "PASS",
  deniedRootMutation: "PASS",
}, null, 2));
