import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMandate } from "../packages/contracts/dist/index.js";
import { buildManifest } from "../apps/server/dist/workspace/manifest.js";
import { commandEnvironmentDigest } from "../apps/worker-agent/dist/gate.js";
import { scopedWorkerEnvironment } from "../apps/worker-agent/dist/environment.js";
import { NamedPipeWorkerClient } from "../apps/server/dist/worker/worker-client.js";
import { currentHostIsApproved, offTargetReason } from "./target-host.mjs";

if (process.platform !== "win32") throw new Error("This integration test requires Windows Job Objects and named pipes.");

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const evidenceLevel = process.env.PI_SUPERAGENT_INTEGRATION_EVIDENCE_LEVEL ?? "simulated";
if (!["simulated", "production"].includes(evidenceLevel)) {
  throw new Error(`Unknown integration evidence level: ${evidenceLevel}`);
}
if (evidenceLevel === "production" && !currentHostIsApproved()) {
  throw new Error(offTargetReason("Worker integration"));
}
const fixture = mkdtempSync(path.join(tmpdir(), "super agent integration "));
const artifacts = path.join(root, "artifacts", "worker");
mkdirSync(artifacts, { recursive: true });
const acceptanceArtifacts = path.join(root, "artifacts", "acceptance");
mkdirSync(acceptanceArtifacts, { recursive: true });
const powerShell = process.env.PI_SUPERAGENT_POWERSHELL ?? "powershell.exe";
const scripts = path.join(root, "apps", "worker-agent", "scripts");
const verificationHost = path.join(scripts, "verification-job.ps1");
const rpcHost = path.join(scripts, "rpc-job-host.ps1");
const processRunner = path.join(root, "apps", "worker-agent", "dist", "process-runner.js");
const evidence = { modelExecuted: false, checks: [] };

function monitor(child) {
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => { output.stdout = `${output.stdout}${chunk}`.slice(-2_000_000); });
  child.stderr?.on("data", (chunk) => { output.stderr = `${output.stderr}${chunk}`.slice(-2_000_000); });
  return output;
}

function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", resolve));
}

async function waitFor(check, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function withTimeout(promise, timeoutMs, description) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}.`)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === "EPERM"; }
}

function scriptDigest(filePath) {
  return createHash("sha256").update(filePath).update("\0").update(readFileSync(filePath)).update("\0").digest("hex");
}

async function runVerification(requestPath) {
  const child = spawn(powerShell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", verificationHost,
    "-NodePath", process.execPath, "-RunnerPath", processRunner, "-RequestPath", requestPath,
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const output = monitor(child);
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(code, 0, output.stderr || output.stdout);
  return JSON.parse(output.stdout.trim().split(/\r?\n/).at(-1));
}

async function verificationChecks() {
  const shellChild = spawn(powerShell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
    `& '${process.execPath.replaceAll("'", "''")}' --version; if ($LASTEXITCODE -ne 0) { exit 1 }`,
  ], {
    windowsHide: true,
    env: scopedWorkerEnvironment(path.join(fixture, "worker-home"), {
      PATH: process.env.PATH ?? "", PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
      SYSTEMROOT: process.env.SystemRoot ?? "C:\\Windows", COMSPEC: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const shellOutput = monitor(shellChild);
  assert.equal(await new Promise((resolve, reject) => {
    shellChild.once("error", reject);
    shellChild.once("exit", resolve);
  }), 0, shellOutput.stderr || shellOutput.stdout);
  assert.match(shellOutput.stdout, new RegExp(process.version.replaceAll(".", "\\.")));
  evidence.checks.push({ name: "powershell_scoped_environment_executes_native_exe", status: "PASS" });

  const successResponse = path.join(fixture, "success-result.json");
  const successRequest = path.join(fixture, "success-request.json");
  writeFileSync(successRequest, JSON.stringify({
    executable: process.execPath, args: ["-e", "console.log('verification-ok')"], cwd: fixture,
    env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SystemRoot ?? "C:\\Windows" },
    responsePath: successResponse, startedAt: new Date().toISOString(), timeoutMs: 30000,
  }));
  const success = await runVerification(successRequest);
  assert.equal(success.exitCode, 0);
  assert.match(success.output, /verification-ok/);
  evidence.checks.push({ name: "verification_job_pass", status: "PASS" });

  const pidPath = path.join(fixture, "verification-tree.json");
  const treeScript = path.join(fixture, "verification-tree.mjs");
  writeFileSync(treeScript, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(process.argv[2], JSON.stringify({ parent: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`);
  const timeoutResponse = path.join(fixture, "timeout-result.json");
  const timeoutRequest = path.join(fixture, "timeout-request.json");
  writeFileSync(timeoutRequest, JSON.stringify({
    executable: process.execPath, args: [treeScript, pidPath], cwd: fixture,
    env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SystemRoot ?? "C:\\Windows" },
    responsePath: timeoutResponse, startedAt: new Date().toISOString(), timeoutMs: 5000,
  }));
  const timeout = await runVerification(timeoutRequest);
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.exitCode, 124);
  const tree = JSON.parse(readFileSync(pidPath, "utf8"));
  await waitFor(() => !processExists(tree.parent) && !processExists(tree.child), "verification process tree termination");
  evidence.checks.push({ name: "verification_job_timeout_kills_tree", status: "PASS", ...tree });
}

async function rpcJobCheck() {
  const pidPath = path.join(fixture, "rpc-tree.json");
  const rpcScript = path.join(fixture, "rpc-fixture.mjs");
  writeFileSync(rpcScript, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(process.env.RPC_TEST_PID_FILE, JSON.stringify({ parent: process.pid, child: child.pid }));
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const index = buffer.indexOf("\\n");
  if (index >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    process.stdout.write(JSON.stringify({ echo: JSON.parse(line) }) + "\\n");
  }
});
setInterval(() => {}, 1000);
`);
  const child = spawn(powerShell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", rpcHost,
    "-NodePath", process.execPath, "-CliPath", rpcScript, "-Workspace", fixture, "-ArgumentJson", "[]",
  ], { windowsHide: true, env: { ...process.env, RPC_TEST_PID_FILE: pidPath }, stdio: ["pipe", "pipe", "pipe"] });
  const output = monitor(child);
  try {
    await waitFor(() => existsSync(pidPath), "RPC fixture startup");
    const line = new Promise((resolve, reject) => {
      let buffer = "";
      const onData = (chunk) => {
        buffer += chunk;
        const index = buffer.indexOf("\n");
        if (index < 0) return;
        child.stdout.off("data", onData);
        resolve(JSON.parse(buffer.slice(0, index)));
      };
      child.stdout.on("data", onData);
      child.once("error", reject);
    });
    child.stdin.write('{"ping":1}\n');
    assert.deepEqual(await withTimeout(line, 10000, "RPC echo").catch((error) => {
      throw new Error(`${error.message}; stdout=${output.stdout}; stderr=${output.stderr}`);
    }), { echo: { ping: 1 } });
  } finally {
    child.stdin.end();
    await exited(child);
  }
  const tree = JSON.parse(readFileSync(pidPath, "utf8"));
  await waitFor(() => !processExists(tree.parent) && !processExists(tree.child), "RPC process tree termination");
  assert.equal(output.stderr, "");
  evidence.checks.push({ name: "rpc_job_disconnect_kills_tree", status: "PASS", ...tree });
}

async function namedPipeCheck() {
  const workerHome = path.join(fixture, "worker-home");
  const workspace = path.join(fixture, "workspace");
  const exports = path.join(fixture, "exports");
  for (const directory of [workerHome, path.join(workspace, "src"), exports]) mkdirSync(directory, { recursive: true });
  const workerEnvironment = {
    PATH: "C:\\Windows\\System32",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    SYSTEMROOT: "C:\\Windows",
    COMSPEC: "C:\\Windows\\System32\\cmd.exe",
  };
  const scopedEnvironment = scopedWorkerEnvironment(workerHome, workerEnvironment);
  const checkScript = path.join(workspace, "check.mjs");
  writeFileSync(checkScript, "import { appendFileSync } from 'node:fs'; appendFileSync('verification-count.txt', 'run\\n'); console.log('worker-verification-ok');\n");
  const command = { id: "check", label: "Integration check", executable: process.execPath, args: ["check.mjs"], timeoutMs: 30000 };
  const contract = {
    schemaVersion: "0.1", ticketId: "T-INTEGRATION", projectId: "integration", goal: "Verify the actual worker integration",
    audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [command],
    acceptance: [{ id: "A1", text: "The fixed check passes", required: true }], baseCommit: "a".repeat(40), policyVersion: "integration-v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "IntegrationTest", confirmedAt: new Date().toISOString() });
  const mandatePath = path.join(exports, "mandate.json");
  const runtimePath = path.join(exports, "commands.json");
  writeFileSync(mandatePath, JSON.stringify(mandate));
  writeFileSync(runtimePath, JSON.stringify([{
    commandId: command.id, executablePath: process.execPath, executableSha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
    cwd: workspace, environmentDigest: commandEnvironmentDigest(command, scopedEnvironment), scriptDigest: scriptDigest(checkScript), scriptPaths: [checkScript],
  }]));

  const pipeName = `pi-superagent-test-${process.pid}-${Date.now()}`;
  const workerHost = path.join(scripts, "worker-host.ps1");
  const service = path.join(root, "apps", "worker-agent", "dist", "agent-service.js");
  const host = spawn(powerShell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", rpcHost,
    "-NodePath", powerShell, "-CliPath", "-NoProfile", "-Workspace", fixture,
    "-ArgumentJson", JSON.stringify(["-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", workerHost,
      "-NodePath", process.execPath, "-ServicePath", service, "-WorkerHome", workerHome, "-PipeName", pipeName]),
  ], { windowsHide: true, env: { ...process.env, PATH: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows" }, stdio: ["pipe", "pipe", "pipe"] });
  const hostOutput = monitor(host);
  const client = new NamedPipeWorkerClient(`\\\\.\\pipe\\${pipeName}`, 10000);
  const ticketId = contract.ticketId;
  const assignmentId = randomUUID();
  try {
    let lastError = null;
    await waitFor(async () => {
      try {
        await client.status({ ticketId, assignmentId, leaseGeneration: 1 });
        return true;
      } catch (error) {
        lastError = error;
        return /Ticket, Assignment or lease generation is stale/.test(String(error));
      }
    }, "named pipe Worker startup").catch((error) => { throw new Error(`${error.message}; ${lastError}; ${hostOutput.stderr}`); });
    const workspaceDigest = buildManifest(workspace).digest;
    const prepareOperation = randomUUID();
    await client.prepare({ operationId: prepareOperation, ticketId, assignmentId, leaseGeneration: 1, workspacePath: workspace, workspaceDigest, mandatePath, commandRuntimePath: runtimePath });
    const checkRunId = randomUUID();
    const verifyInput = {
      operationId: randomUUID(), ticketId, assignmentId, leaseGeneration: 1, approvalHash: mandate.approvalHash,
      checkRunId, commandId: command.id, workspacePath: workspace, mandatePath, commandRuntimePath: runtimePath,
      finalHead: "b".repeat(40), finalTree: "c".repeat(40), powerShellExecutable: powerShell, workerHome,
      workerEnvironment,
    };
    const first = await client.verify(verifyInput);
    assert.equal(first.status, "PASS", first.output);
    assert.match(first.output, /worker-verification-ok/);
    const replay = await client.verify(verifyInput);
    assert.deepEqual(replay, first);
    assert.equal(readFileSync(path.join(workspace, "verification-count.txt"), "utf8"), "run\n");
    await client.stop({ operationId: randomUUID(), ticketId, assignmentId, leaseGeneration: 1 });
    evidence.checks.push({
      name: "named_pipe_prepare_verify_replay_stop",
      status: "PASS",
      checkRunId,
      runtimeDigest: first.runtimeDigest,
      operationReplaySideEffects: 1,
      verificationRunsObserved: 1,
    });

    const recoveredAssignmentId = randomUUID();
    const recoveredWorkspaceDigest = buildManifest(workspace).digest;
    await client.prepare({
      operationId: randomUUID(), ticketId, assignmentId: recoveredAssignmentId, leaseGeneration: 2,
      workspacePath: workspace, workspaceDigest: recoveredWorkspaceDigest, mandatePath, commandRuntimePath: runtimePath,
    });
    let staleRejected = false;
    try {
      await client.status({ ticketId, assignmentId, leaseGeneration: 1 });
    } catch (error) {
      staleRejected = /Ticket, Assignment or lease generation is stale/.test(String(error));
    }
    assert.equal(staleRejected, true, "the previous lease generation must be fenced");
    const current = await client.status({ ticketId, assignmentId: recoveredAssignmentId, leaseGeneration: 2 });
    assert.equal(current.leaseGeneration, 2);
    await client.stop({ operationId: randomUUID(), ticketId, assignmentId: recoveredAssignmentId, leaseGeneration: 2 });
    evidence.checks.push({
      name: "lease_generation_fences_previous_assignment",
      status: "PASS",
      staleRejected,
      activeAssignmentId: recoveredAssignmentId,
      activeLeaseGeneration: 2,
    });
  } catch (error) {
    throw new Error(`Named pipe stage failed: ${error?.stack ?? error}; stdout=${hostOutput.stdout}; stderr=${hostOutput.stderr}`);
  } finally {
    host.stdin.end();
    await exited(host);
  }
  assert.equal(hostOutput.stderr, "");
}

try {
  await verificationChecks();
  await rpcJobCheck();
  await namedPipeCheck();
  writeFileSync(path.join(artifacts, "integration.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  const acceptance = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    simulated: evidenceLevel !== "production",
    evidenceKind: evidenceLevel === "production"
      ? "target_worker_process_integration"
      : "worker_process_integration_fixture",
    modelExecuted: false,
    matrix: [{
      id: "A47",
      status: "PASS",
      evidence: "Windows Job Object abort/disconnect cleanup plus stale lease fencing.",
    }],
    checks: evidence.checks,
  };
  const acceptancePath = path.join(
    acceptanceArtifacts,
    evidenceLevel === "production" ? "worker-integration-production.json" : "worker-integration-simulated.json",
  );
  writeFileSync(acceptancePath, `${JSON.stringify(acceptance, null, 2)}\n`);
  writeFileSync(`${acceptancePath}.sha256`, `${createHash("sha256").update(readFileSync(acceptancePath)).digest("hex")}\n`);
  console.log("WORKER_INTEGRATION_PASS verification jobs, RPC disconnect, named pipe, idempotent verify, and process-tree cleanup.");
} catch (error) {
  appendFileSync(path.join(artifacts, "integration-error.log"), `${error?.stack ?? error}\n`);
  throw error;
}
