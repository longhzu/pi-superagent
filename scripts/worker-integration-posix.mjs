import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMandate } from "../packages/contracts/dist/index.js";
import { buildManifest } from "../apps/server/dist/workspace/manifest.js";
import { commandEnvironmentDigest } from "../apps/worker-agent/dist/gate.js";
import { scopedWorkerEnvironment } from "../apps/worker-agent/dist/environment.js";
import { NamedPipeWorkerClient } from "../apps/server/dist/worker/worker-client.js";

if (process.platform === "win32") {
  throw new Error("This integration test is the POSIX counterpart to worker-integration.mjs.");
}

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const evidenceLevel = process.env.PI_SUPERAGENT_INTEGRATION_EVIDENCE_LEVEL ?? "simulated";
if (!["simulated", "production"].includes(evidenceLevel)) {
  throw new Error(`Unknown integration evidence level: ${evidenceLevel}`);
}
const fixture = mkdtempSync(path.join(tmpdir(), "superagent-posix-integration-"));
const artifacts = path.join(root, "artifacts", "worker");
const acceptanceArtifacts = path.join(root, "artifacts", "acceptance");
mkdirSync(artifacts, { recursive: true });
mkdirSync(acceptanceArtifacts, { recursive: true });
const scripts = path.join(root, "apps", "worker-agent", "scripts");
const verificationHost = path.join(scripts, "verification-job.mjs");
const rpcHost = path.join(scripts, "rpc-job-host.mjs");
const workerHost = path.join(scripts, "worker-host.mjs");
const processRunner = path.join(root, "apps", "worker-agent", "dist", "process-runner.js");
const evidence = { modelExecuted: false, checks: [] };
const children = new Set();

function runHost(script, args, options = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: options.cwd ?? fixture,
    env: options.env ?? process.env,
    detached: process.platform !== "win32",
    stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  const output = { stdout: Buffer.alloc(0), stderr: "" };
  child.stdout?.on("data", (chunk) => { output.stdout = Buffer.concat([output.stdout, Buffer.from(chunk)]); });
  child.stderr?.on("data", (chunk) => { output.stderr = `${output.stderr}${chunk.toString("utf8")}`.slice(-100_000); });
  child.once("close", () => children.delete(child));
  return { child, output };
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => child.once("close", resolve));
}

async function waitFor(check, description, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function scriptDigest(filePath) {
  return createHash("sha256").update(filePath).update("\0").update(readFileSync(filePath)).update("\0").digest("hex");
}

async function runVerification(requestPath) {
  const invocation = runHost(verificationHost, [
    "--node", process.execPath,
    "--runner", processRunner,
    "--request", requestPath,
  ]);
  const code = await new Promise((resolve, reject) => {
    invocation.child.once("exit", resolve);
    invocation.child.once("error", reject);
  });
  assert.equal(code, 0, invocation.output.stderr || invocation.output.stdout.toString("utf8"));
  const finalLine = invocation.output.stdout.toString("utf8").trim().split(/\r?\n/).at(-1) ?? "";
  return JSON.parse(finalLine);
}

async function verificationChecks() {
  const successResponse = path.join(fixture, "success-result.json");
  const successRequest = path.join(fixture, "success-request.json");
  writeFileSync(successRequest, JSON.stringify({
    executable: process.execPath, args: ["-e", "console.log('verification-ok')"], cwd: fixture,
    env: { PATH: process.env.PATH ?? "" }, responsePath: successResponse,
    startedAt: new Date().toISOString(), timeoutMs: 30_000,
  }));
  const success = await runVerification(successRequest);
  assert.equal(success.exitCode, 0);
  assert.match(success.output, /verification-ok/);
  evidence.checks.push({ name: "posix_scoped_environment_executes_native_exe", status: "PASS" });

  const pidPath = path.join(fixture, "verification-tree.json");
  const treeScript = path.join(fixture, "verification-tree.mjs");
  writeFileSync(treeScript, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.argv[2], JSON.stringify({ parent: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`);
  const timeoutResponse = path.join(fixture, "timeout-result.json");
  const timeoutRequest = path.join(fixture, "timeout-request.json");
  writeFileSync(timeoutRequest, JSON.stringify({
    executable: process.execPath, args: [treeScript, pidPath], cwd: fixture,
    env: { PATH: process.env.PATH ?? "" }, responsePath: timeoutResponse,
    startedAt: new Date().toISOString(), timeoutMs: 2000,
  }));
  const timeout = await runVerification(timeoutRequest);
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.exitCode, 124);
  const tree = JSON.parse(readFileSync(pidPath, "utf8"));
  await waitFor(() => !processExists(tree.parent) && !processExists(tree.child), "verification process-tree termination");
  evidence.checks.push({ name: "posix_verification_timeout_kills_process_group", status: "PASS", ...tree });
}

async function rpcJobCheck() {
  const pidPath = path.join(fixture, "rpc-tree.json");
  const rpcScript = path.join(fixture, "rpc-fixture.mjs");
  writeFileSync(rpcScript, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.RPC_TEST_PID_FILE, JSON.stringify({ parent: process.pid, child: child.pid }));
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const index = buffer.indexOf("\\n");
  if (index >= 0) {
    const request = JSON.parse(buffer.slice(0, index));
    process.stdout.write(JSON.stringify({ echo: request }) + "\\n");
    process.exit(0);
  }
});
process.stdin.on("end", () => process.exit(0));
`);
  const invocation = runHost(rpcHost, [
    "--node", process.execPath,
    "--cli", rpcScript,
    "--workspace", fixture,
    "--args", "[]",
  ], { env: { ...process.env, RPC_TEST_PID_FILE: pidPath } });
  try {
    await waitFor(() => existsSync(pidPath), "RPC fixture startup");
    const responsePromise = new Promise((resolve, reject) => {
      let buffer = "";
      const onData = (chunk) => {
        buffer += chunk;
        const index = buffer.indexOf("\n");
        if (index < 0) return;
        invocation.child.stdout.off("data", onData);
        resolve(JSON.parse(buffer.slice(0, index)));
      };
      invocation.child.stdout.on("data", onData);
      invocation.child.once("error", reject);
    });
    invocation.child.stdin.write('{"ping":1}\n');
    const response = await Promise.race([
      responsePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("RPC response timed out")), 10_000)),
    ]);
    assert.deepEqual(response, { echo: { ping: 1 } });
  } finally {
    invocation.child.stdin.end();
    await exited(invocation.child);
  }
  const tree = JSON.parse(readFileSync(pidPath, "utf8"));
  await waitFor(() => !processExists(tree.parent) && !processExists(tree.child), "RPC process-tree termination");
  evidence.checks.push({ name: "posix_rpc_disconnect_kills_process_group", status: "PASS", ...tree });
}

async function unixSocketCheck() {
  const workerHome = path.join(fixture, "worker-home");
  const workspace = path.join(fixture, "workspace");
  const exports = path.join(fixture, "exports");
  for (const directory of [workerHome, path.join(workspace, "src"), exports]) {
    mkdirSync(directory, { recursive: true });
  }
  const checkScript = path.join(workspace, "check.mjs");
  writeFileSync(checkScript, "import { appendFileSync } from 'node:fs'; appendFileSync('verification-count.txt', 'run\\n'); console.log('worker-verification-ok');\n");
  const command = { id: "check", label: "Integration check", executable: process.execPath, args: ["check.mjs"], timeoutMs: 30_000 };
  const contract = {
    schemaVersion: "0.1", ticketId: "T-INTEGRATION-POSIX", projectId: "integration",
    goal: "Verify the actual POSIX worker integration", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [command],
    acceptance: [{ id: "A1", text: "The fixed check passes", required: true }],
    baseCommit: "a".repeat(40), policyVersion: "posix-integration-v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({
    mandateId: randomUUID(), contract, confirmedBy: "IntegrationTest", confirmedAt: new Date().toISOString(),
  });
  const workerEnvironment = { PATH: process.env.PATH ?? "" };
  const scopedEnvironment = scopedWorkerEnvironment(workerHome, workerEnvironment);
  const mandatePath = path.join(exports, "mandate.json");
  const runtimePath = path.join(exports, "commands.json");
  writeFileSync(mandatePath, JSON.stringify(mandate));
  writeFileSync(runtimePath, JSON.stringify([{
    commandId: command.id, executablePath: process.execPath,
    executableSha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
    cwd: workspace, environmentDigest: commandEnvironmentDigest(command, scopedEnvironment),
    scriptDigest: scriptDigest(checkScript), scriptPaths: [checkScript],
  }]));
  const socketPath = path.join(fixture, "worker.sock");
  const invocation = runHost(workerHost, [
    "--node", process.execPath,
    "--service", path.join(root, "apps", "worker-agent", "dist", "agent-service.js"),
    "--worker-home", workerHome,
    "--socket", socketPath,
  ]);
  const client = new NamedPipeWorkerClient(socketPath, 10_000);
  const assignmentId = randomUUID();
  try {
    await waitFor(async () => {
      try {
        await client.status({ ticketId: contract.ticketId, assignmentId, leaseGeneration: 1 });
        return true;
      } catch (error) {
        return /stale|not running|closed|ENOENT|refused|reset/i.test(String(error));
      }
    }, "Unix socket Worker startup");
    const workspaceDigest = buildManifest(workspace).digest;
    await client.prepare({
      operationId: randomUUID(), ticketId: contract.ticketId, assignmentId, leaseGeneration: 1,
      workspacePath: workspace, workspaceDigest, mandatePath, commandRuntimePath: runtimePath,
    });
    const verifyInput = {
      operationId: randomUUID(), ticketId: contract.ticketId, assignmentId, leaseGeneration: 1,
      approvalHash: mandate.approvalHash, checkRunId: randomUUID(), commandId: command.id,
      workspacePath: workspace, mandatePath, commandRuntimePath: runtimePath,
      finalHead: "b".repeat(40), finalTree: "c".repeat(40),
      powerShellExecutable: process.execPath, workerHome, workerEnvironment,
    };
    const first = await client.verify(verifyInput);
    assert.equal(first.status, "PASS", first.output);
    assert.match(first.output, /worker-verification-ok/);
    const replay = await client.verify(verifyInput);
    assert.deepEqual(replay, first);
    assert.equal(readFileSync(path.join(workspace, "verification-count.txt"), "utf8"), "run\n");
    await client.stop({
      operationId: randomUUID(), ticketId: contract.ticketId, assignmentId, leaseGeneration: 1,
    });

    const recoveredAssignmentId = randomUUID();
    await client.prepare({
      operationId: randomUUID(), ticketId: contract.ticketId, assignmentId: recoveredAssignmentId,
      leaseGeneration: 2, workspacePath: workspace, workspaceDigest: buildManifest(workspace).digest,
      mandatePath, commandRuntimePath: runtimePath,
    });
    await assert.rejects(
      () => client.status({ ticketId: contract.ticketId, assignmentId, leaseGeneration: 1 }),
      /Ticket, Assignment or lease generation is stale/,
    );
    const current = await client.status({
      ticketId: contract.ticketId, assignmentId: recoveredAssignmentId, leaseGeneration: 2,
    });
    assert.equal(current.leaseGeneration, 2);
    await client.stop({
      operationId: randomUUID(), ticketId: contract.ticketId,
      assignmentId: recoveredAssignmentId, leaseGeneration: 2,
    });
    evidence.checks.push({
      name: "posix_socket_prepare_verify_replay_stop",
      status: "PASS",
      operationReplaySideEffects: 1,
      verificationRunsObserved: 1,
      activeLeaseGeneration: current.leaseGeneration,
    });
  } catch (error) {
    throw new Error(`Unix socket stage failed: ${error?.stack ?? error}; stderr=${invocation.output.stderr}`);
  } finally {
    invocation.child.stdin.end();
    if (invocation.child.exitCode === null && invocation.child.signalCode === null) {
      try {
        process.kill(-invocation.child.pid, "SIGTERM");
      } catch {
        invocation.child.kill("SIGTERM");
      }
    }
    await Promise.race([exited(invocation.child), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    if (invocation.child.exitCode === null && invocation.child.signalCode === null) invocation.child.kill("SIGKILL");
    await exited(invocation.child);
  }
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

try {
  await verificationChecks();
  await rpcJobCheck();
  await unixSocketCheck();
  writeFileSync(path.join(artifacts, "integration.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  const acceptance = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    platform: process.platform,
    simulated: evidenceLevel !== "production",
    evidenceKind: evidenceLevel === "production"
      ? "posix_worker_process_integration"
      : "posix_worker_process_integration_fixture",
    modelExecuted: false,
    matrix: [{
      id: "A47",
      status: "PASS",
      evidence: "POSIX process-group timeout/disconnect cleanup plus Unix socket stale lease fencing.",
    }],
    checks: evidence.checks,
  };
  const acceptancePath = path.join(
    acceptanceArtifacts,
    evidenceLevel === "production" ? "worker-integration-production.json" : "worker-integration-simulated.json",
  );
  writeFileSync(acceptancePath, `${JSON.stringify(acceptance, null, 2)}\n`);
  writeFileSync(`${acceptancePath}.sha256`, `${createHash("sha256").update(readFileSync(acceptancePath)).digest("hex")}\n`);
  console.log("WORKER_INTEGRATION_PASS POSIX verification jobs, RPC disconnect, Unix socket, idempotent verify, and process-tree cleanup.");
} catch (error) {
  appendFileSync(path.join(artifacts, "integration-error.log"), `${error?.stack ?? error}\n`);
  throw error;
} finally {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
  rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
