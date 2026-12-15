import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeEnvironmentSnapshot } from "./a05-env-snapshot.mjs";
import { currentHostIsApproved, offTargetReason } from "./target-host.mjs";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const workerHome = path.resolve(process.env.PI_SUPERAGENT_WORKER_HOME ?? process.env.USERPROFILE ?? "");
const evidenceLevel = process.env.PI_SUPERAGENT_ENVIRONMENT_PROBE_LEVEL ?? "production";
const expectedWorkerSid = String(process.env.PI_SUPERAGENT_EXPECTED_WORKER_SID ?? "").trim();
const resultPath = path.resolve(
  process.env.PI_SUPERAGENT_A05_RESULT
    ?? path.join(workerHome, "acceptance", "a05", "a05-environment-production.json"),
);
const probeRoot = path.join(workerHome, "acceptance", "a05", `run-${randomUUID()}`);
const auditDirectory = path.join(probeRoot, "audit");
const forbiddenName = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|ACCESS_KEY|AUTH_?FILE|CONTROL_DB)/i;
const forbiddenValue = /(?:C:\\PiSuperAgent\\control|C:\\PiSuperAgent\\data|control\.db|bootstrap\.secret|agent[\\/]auth\.json|github_token|aws_secret_access_key)/i;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writeResult(value) {
  mkdirSync(path.dirname(resultPath), { recursive: true });
  const result = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    simulated: evidenceLevel !== "production",
    evidenceKind: evidenceLevel === "production"
      ? "target_process_environment_probe"
      : "process_environment_probe_fixture",
    ...value,
  };
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(resultPath, serialized, { encoding: "utf8", mode: 0o600 });
  writeFileSync(`${resultPath}.sha256`, `${sha256(serialized)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.status === "PASS" ? 0 : result.status === "NOT_RUN" ? 2 : 1);
}

function scanSnapshot(snapshotPath) {
  if (!existsSync(snapshotPath)) throw new Error(`Missing environment snapshot: ${snapshotPath}`);
  const raw = readFileSync(snapshotPath, "utf8");
  const snapshot = JSON.parse(raw);
  const suspiciousNames = [];
  const suspiciousValues = [];
  for (const [name, value] of Object.entries(snapshot.environment ?? {})) {
    if (forbiddenName.test(name)) suspiciousNames.push(name);
    if (typeof value === "string" && forbiddenValue.test(value)) suspiciousValues.push(name);
  }
  const sidMatch = String(snapshot.identity?.user?.stdout ?? "").match(/S-1-\d+(?:-\d+)+/);
  const groupSids = [...String(snapshot.identity?.groups?.stdout ?? "").matchAll(/S-1-\d+(?:-\d+)+/g)]
    .map((match) => match[0]);
  return {
    layer: snapshot.layer,
    path: snapshotPath,
    sha256: sha256(raw),
    pid: snapshot.pid,
    parentPid: snapshot.parentPid,
    sid: sidMatch?.[0] ?? null,
    environmentKeyCount: Object.keys(snapshot.environment ?? {}).length,
    environmentKeys: Object.keys(snapshot.environment ?? {}).sort(),
    suspiciousNames: [...new Set(suspiciousNames)].sort(),
    suspiciousValueBindings: [...new Set(suspiciousValues)].sort(),
    brokerTokenPresent: Object.hasOwn(snapshot.environment ?? {}, "PI_SUPERAGENT_BROKER_TOKEN"),
    brokerPortPresent: Object.hasOwn(snapshot.environment ?? {}, "PI_SUPERAGENT_BROKER_PORT"),
    administratorsGroupPresent: groupSids.includes("S-1-5-32-544"),
    raw,
  };
}

if (!workerHome) writeResult({ status: "FAIL", reason: "Worker home is unavailable." });
if (evidenceLevel === "production" && !currentHostIsApproved()) {
  writeResult({ status: "NOT_RUN", reason: offTargetReason("A05") });
}
if (evidenceLevel === "production" && !/^S-1-\d+(?:-\d+)+$/.test(expectedWorkerSid)) {
  writeResult({
    status: "NOT_RUN",
    reason: "Production A05 evidence requires PI_SUPERAGENT_EXPECTED_WORKER_SID with the approved pi-worker SID.",
  });
}

async function runProbe() {
mkdirSync(auditDirectory, { recursive: true });
const workerSnapshotPath = path.join(workerHome, "acceptance", "a05", "worker-agent-environment.json");
const preloadPath = path.join(productRoot, "scripts", "a05-worker-preload.cjs");
const servicePath = path.join(productRoot, "apps", "worker-agent", "dist", "agent-service.js");
const workerAgent = spawn(process.execPath, ["--require", preloadPath, servicePath], {
  cwd: workerHome,
  env: {
    ...process.env,
    PI_SUPERAGENT_WORKER_HOME: workerHome,
  },
  stdio: ["pipe", "ignore", "ignore"],
  windowsHide: true,
});
await new Promise((resolve) => setTimeout(resolve, 300));
workerAgent.stdin.end();
const workerAgentExit = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    if (workerAgent.exitCode === null) workerAgent.kill();
    resolve({ code: workerAgent.exitCode, timeout: true });
  }, 10_000);
  workerAgent.once("exit", (code) => {
    clearTimeout(timer);
    resolve({ code, timeout: false });
  });
});

const contracts = await import(pathToFileURL(path.join(productRoot, "packages", "contracts", "dist", "index.js")).href);
const rpc = await import(pathToFileURL(path.join(productRoot, "apps", "worker-agent", "dist", "rpc.js")).href);
const assignmentId = randomUUID();
const contract = {
  schemaVersion: "0.1",
  ticketId: "T-A05-ENVIRONMENT",
  projectId: "acceptance",
  goal: "Export the actual worker process environment chain",
  audience: "Operators",
  includedScope: ["src"],
  excludedScope: [],
  allowedRoots: ["src"],
  commands: [{ id: "check", label: "No-op", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
  acceptance: [{ id: "A1", text: "Environment evidence is exported", required: true }],
  baseCommit: "a".repeat(40),
  policyVersion: "a05-v1",
  budget: {
    activeMinutes: 30,
    repairRounds: 5,
    tokenLimit: 200_000,
    roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 },
  },
  model: { provider: "upstream", name: "deepseek-v4.1-flash" },
  remoteWrite: false,
  productionAccess: false,
};
const mandate = contracts.createMandate({
  mandateId: randomUUID(),
  contract,
  confirmedBy: "AcceptanceProbe",
  confirmedAt: new Date().toISOString(),
});
const workspacePath = path.join(probeRoot, "workspace");
const mandatePath = path.join(probeRoot, "mandate.json");
const runtimePath = path.join(probeRoot, "runtime.json");
mkdirSync(path.join(workspacePath, "src"), { recursive: true });
writeFileSync(mandatePath, JSON.stringify(mandate), { encoding: "utf8", mode: 0o600 });
writeFileSync(runtimePath, "[]\n", { encoding: "utf8", mode: 0o600 });

const options = {
  role: "Worker",
  workspacePath,
  mandatePath,
  runtimePath,
  approvalHash: mandate.approvalHash,
  assignmentId,
  leaseGeneration: 1,
  brokerToken: randomUUID().replaceAll("-", "").repeat(2).slice(0, 64),
  brokerPort: 1,
  soulPath: path.join(productRoot, "config", "SOUL.md"),
  gateExtensionPath: path.join(productRoot, "scripts", "a05-pi-environment-extension.mjs"),
  piCliPath: process.env.PI_SUPERAGENT_PI_CLI
    ?? path.join(productRoot, "runtime", "pi-1.5.2", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
  nodeExecutable: process.execPath,
  powerShellExecutable: process.env.PI_SUPERAGENT_POWERSHELL ?? "powershell.exe",
  workerHome,
  environment: process.env,
  onPendingAction: () => {},
  onSettled: () => {},
  onFailure: () => {},
};

let piFailure = null;
let pi = null;
try {
  pi = new rpc.PiRpcClient(options);
  await pi.start();
} catch (error) {
  piFailure = error instanceof Error ? error.message : String(error);
} finally {
  if (pi) {
    try { await pi.stop(); } catch (error) { piFailure ??= error instanceof Error ? error.message : String(error); }
  }
}

const expectedAuditDirectory = rpc.buildPiEnvironment(options).PI_SUPERAGENT_AUDIT_DIR;
const snapshots = [
  scanSnapshot(workerSnapshotPath),
  scanSnapshot(path.join(expectedAuditDirectory, "pi-environment.json")),
  scanSnapshot(path.join(expectedAuditDirectory, "grandchild-environment.json")),
];
const rawSnapshots = snapshots.map(({ raw, ...snapshot }) => {
  void raw;
  return snapshot;
});
const userSids = snapshots.map((snapshot) => snapshot.sid).filter(Boolean);
const commonSid = userSids.length === snapshots.length && new Set(userSids).size === 1 ? userSids[0] : null;
const expectedSidMatches = expectedWorkerSid
  ? userSids.length === snapshots.length && userSids.every((sid) => sid === expectedWorkerSid)
  : null;
const suspicious = snapshots.some((snapshot) =>
  snapshot.suspiciousNames.length
  || snapshot.suspiciousValueBindings.length
  || snapshot.brokerTokenPresent
  || snapshot.brokerPortPresent
  || snapshot.administratorsGroupPresent);
const sidInvalid = !commonSid
  || (evidenceLevel === "production" && expectedSidMatches !== true)
  || (evidenceLevel !== "production" && expectedSidMatches === false);
const status = piFailure || suspicious || sidInvalid || workerAgentExit.code !== 0 ? "FAIL" : "PASS";
writeResult({
  status,
  reason: status === "PASS"
    ? "Actual worker-agent, Pi, and grandchild environment snapshots contain no forbidden credential names, control paths, or inherited broker credential."
    : [
      piFailure ? `Pi process failed; diagnostic sha256=${sha256(piFailure)}.` : null,
      suspicious ? "A forbidden environment binding was found." : null,
      !commonSid ? "The three process layers did not report one shared pi-worker SID." : null,
      sidInvalid && commonSid ? `The shared SID ${commonSid} did not match the approved pi-worker SID.` : null,
      workerAgentExit.code !== 0 ? `Worker-agent probe exited ${workerAgentExit.code}.` : null,
    ].filter(Boolean).join(" "),
  matrix: [{ id: "A05", status }],
  processChain: {
    workerAgent: { exitCode: workerAgentExit.code, timedOut: workerAgentExit.timeout },
    pi: {
      started: Boolean(pi),
      failureRecorded: Boolean(piFailure),
      failureSha256: piFailure ? sha256(piFailure) : null,
      sessionPath: pi?.sessionPath ?? null,
    },
  },
  commonSid,
  expectedWorkerSid: expectedWorkerSid || null,
  expectedSidMatches,
  snapshots: rawSnapshots,
  resultSha256Inputs: snapshots.map(({ path: snapshotPath, sha256: snapshotHash }) => ({ path: snapshotPath, sha256: snapshotHash })),
  runnerEnvironmentKeys: Object.keys(process.env).sort(),
  identity: writeEnvironmentSnapshot("runner", path.join(auditDirectory, "runner-environment.json")),
});
}

runProbe().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  writeResult({
    status: "FAIL",
    reason: `A05 process-environment probe failed; diagnostic sha256=${sha256(message)}.`,
    errorSha256: sha256(message),
    matrix: [{ id: "A05", status: "FAIL" }],
    commonSid: null,
    expectedWorkerSid: expectedWorkerSid || null,
    expectedSidMatches: false,
    snapshots: [],
    resultSha256Inputs: [],
  });
});
