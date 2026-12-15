import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { currentHostIsApproved, offTargetReason } from "./target-host.mjs";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const evidenceLevel = process.env.PI_SUPERAGENT_RESTART_PROBE_LEVEL ?? "production";
// Seed-only pass: write the four stage fixtures through the real Store and stop. It exists so the
// PendingAction contract this probe depends on is exercised by `npm run check` on any host, without
// starting four isolated ControlPlanes. It is fixture work, never graded as A27 production evidence.
const seedOnly = process.env.PI_SUPERAGENT_A27_SEED_ONLY === "1";
const outputPath = path.resolve(
  process.env.PI_SUPERAGENT_A27_RESULT
    ?? path.join(
      productRoot,
      "artifacts",
      "acceptance",
      evidenceLevel === "production" ? "a27-restart-production.json" : "a27-restart-fixture.json",
    ),
);
const importProduct = (relative) => import(pathToFileURL(path.join(productRoot, relative)).href);
const { Store } = await importProduct("apps/server/dist/store/store.js");
const { createMandate } = await importProduct("packages/contracts/dist/index.js");
const servicePath = path.join(productRoot, "apps", "server", "dist", "index.js");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writeResult(value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const result = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    simulated: evidenceLevel !== "production",
    evidenceKind: evidenceLevel === "production"
      ? "target_controlplane_restart_probe"
      : "controlplane_restart_probe_fixture",
    modelExecuted: false,
    productionServiceTouched: false,
    ...value,
  };
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(outputPath, serialized, { encoding: "utf8", mode: 0o600 });
  writeFileSync(`${outputPath}.sha256`, `${sha256(serialized)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "PASS" ? 0 : result.status === "NOT_RUN" ? 2 : 1;
  return result.status;
}

function contractFor(ticketId) {
  return {
    schemaVersion: "0.1",
    ticketId,
    projectId: "a27-acceptance",
    goal: "Verify persisted accounting across an isolated ControlPlane restart",
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commands: [{
      id: "check",
      label: "Version check",
      executable: process.execPath,
      args: ["--version"],
      timeoutMs: 30_000,
    }],
    acceptance: [{ id: "A1", text: "Restart preserves accounting", required: true }],
    baseCommit: "a".repeat(40),
    policyVersion: "a27-v1",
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
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate an isolated loopback port."));
        return;
      }
      const port = address.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function seedStage(home, stage, index) {
  const dbPath = path.join(home, "data", "control.db");
  const store = new Store(dbPath);
  try {
    const event = {
      id: randomUUID(),
      sourceKind: "local_panel",
      sourceInstanceId: "a27-acceptance",
      receivedAt: new Date().toISOString(),
      actor: { id: "Acceptance", displayName: "Acceptance" },
      requestText: `A27 ${stage} stage restart fixture`,
      metadata: { stage },
    };
    const ticket = store.receiveEvent(event);
    store.saveProposal(ticket.id, {
      goal: event.requestText,
      audience: "Operators",
      includedScope: ["src"],
      excludedScope: [],
      allowedRoots: ["src"],
      commandIds: ["check"],
      acceptance: [{ id: "A1", text: "Restart preserves accounting", required: true }],
      risks: [],
      ambiguities: [],
      steps: ["Seed stage state", "Restart the isolated service"],
    });
    const mandate = createMandate({
      mandateId: randomUUID(),
      contract: contractFor(ticket.id),
      confirmedBy: "Acceptance",
      confirmedAt: new Date().toISOString(),
    });
    store.saveContractAndQueue(mandate);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    store.updateAssignment(assignment.id, { state: "PREPARING" });
    store.openBudgetSegment(ticket.id, assignment.id);
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    store.db.prepare("UPDATE budget_segments SET started_at=?, heartbeat_at=? WHERE assignment_id=? AND ended_at IS NULL")
      .run(startedAt, new Date().toISOString(), assignment.id);
    store.recordUsage({
      role: "Worker",
      ticketId: ticket.id,
      mandateId: mandate.mandateId,
      assignmentId: assignment.id,
      requestId: `a27-${stage}-${randomUUID()}`,
      attempt: 1,
      input: 900 + index,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      total: 1_000 + index,
      simulated: true,
      createdAt: new Date().toISOString(),
    });
    for (let round = 0; round < 2; round += 1) {
      store.recordRepairAttempt({
        ticketId: ticket.id,
        assignmentId: assignment.id,
        finalHead: `${round + 1}`.repeat(40).slice(0, 40),
        failureSignature: `a27-${stage}-failure-${round}`,
        progressDigest: `a27-${stage}-progress-${round}`,
        failureSummary: `A27 ${stage} seeded repair round ${round}`,
      });
    }
    if (stage === "model") {
      store.updateTask(ticket.id, { state: "PREPARING" });
    } else if (stage === "tool") {
      store.updateAssignment(assignment.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING" });
      store.appendEvent(ticket.id, { type: "tool_stage_seed", message: "Seeded an in-flight tool execution boundary." });
    } else if (stage === "wait") {
      store.updateAssignment(assignment.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING" });
      store.createPendingAction({
        id: randomUUID(),
        ticketId: ticket.id,
        assignmentId: assignment.id,
        // The store demands both multi-agent fields be named explicitly, null included. This fixture
        // predates them, and on the target the throw killed the probe during seeding, so A27's human-wait
        // leg was never actually exercised. The probe seeds no AgentNode, so the honest value is null.
        agentNodeId: null,
        workerSlot: assignment.workerSlot,
        leaseGeneration: assignment.leaseGeneration,
        approvalHash: mandate.approvalHash,
        inputDigest: "b".repeat(64),
        toolName: "powershell",
        reason: "A27 human wait stage fixture",
        summary: "Get-Content src/a.txt",
        state: "PENDING",
        createdAt: new Date().toISOString(),
      });
    } else if (stage === "verification") {
      store.updateAssignment(assignment.id, { state: "VERIFYING" });
      store.updateTask(ticket.id, { state: "VERIFYING" });
      store.recordEvidence({
        id: randomUUID(),
        ticketId: ticket.id,
        kind: "verification_log",
        path: path.join(home, "verification.log"),
        sha256: "c".repeat(64),
        finalHead: "d".repeat(40),
        finalTree: "e".repeat(40),
        checkRunId: null,
        valid: true,
        createdAt: new Date().toISOString(),
      });
    } else {
      throw new Error(`Unknown A27 stage: ${stage}`);
    }
    const seeded = store.getTask(ticket.id);
    return {
      ticketId: ticket.id,
      mandateId: mandate.mandateId,
      assignmentId: assignment.id,
      seededState: seeded.state,
      usage: seeded.usage,
      evidenceValidBefore: store.listEvidence(ticket.id).map((item) => item.valid),
    };
  } finally {
    store.close();
  }
}

function snapshot(home, ticketId) {
  const store = new Store(path.join(home, "data", "control.db"));
  try {
    const task = store.getTask(ticketId);
    return {
      state: task.state,
      activeAssignmentId: task.activeAssignmentId,
      failureReason: task.failureReason,
      usage: task.usage,
      evidenceValidity: store.listEvidence(ticketId).map((item) => item.valid),
      pendingActionStates: store.listPendingActions(ticketId).map((item) => item.state),
      events: store.listEvents(ticketId).map((event) => event.type),
    };
  } finally {
    store.close();
  }
}

async function waitForHealth(port, child) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Isolated ControlPlane exited with code ${child.exitCode}.`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
    } catch { /* The isolated listener may still be starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Isolated ControlPlane did not become healthy.");
}

async function startAndStop(home, port, brokerPort, pipeName) {
  const childEnv = {
    ...process.env,
    PI_SUPERAGENT_HOME: home,
    PI_SUPERAGENT_PORT: String(port),
    PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
    PI_SUPERAGENT_WORKER_PIPE: pipeName,
    PI_SUPERAGENT_PROJECTS: path.join(home, "projects.yaml"),
  };
  delete childEnv.PI_SUPERAGENT_UPSTREAM_URL;
  delete childEnv.PI_SUPERAGENT_SIMULATED;
  let stderr = "";
  let stdout = "";
  const child = spawn(process.execPath, [servicePath], {
    cwd: productRoot,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (chunk) => { stdout = `${stdout}${Buffer.from(chunk).toString("utf8")}`.slice(-4_000); });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${Buffer.from(chunk).toString("utf8")}`.slice(-4_000); });
  try {
    await waitForHealth(port, child);
  } catch (error) {
    child.kill();
    throw new Error(`${error instanceof Error ? error.message : String(error)} stdoutSha256=${sha256(stdout)} stderrSha256=${sha256(stderr)}`);
  }
  if (child.exitCode === null) child.kill("SIGTERM");
  if (child.exitCode === null) {
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
  }
  if (child.exitCode === null) child.kill();
  return {
    stdoutSha256: sha256(stdout),
    stderrSha256: sha256(stderr),
    exitCode: child.exitCode,
  };
}

function assertTransition(stage, seeded, afterFirst) {
  const expectedState = stage === "verification" ? "FAILED" : "INTERRUPTED";
  assert.equal(afterFirst.state, expectedState, JSON.stringify({ stage, seeded, afterFirst }));
  assert.equal(afterFirst.activeAssignmentId, null);
  assert.equal(afterFirst.usage.tokens.total, seeded.usage.tokens.total);
  assert.equal(afterFirst.usage.repairRounds, seeded.usage.repairRounds);
  assert.equal(afterFirst.usage.activeMs, seeded.usage.activeMs);
  if (stage === "verification") {
    assert.ok(afterFirst.evidenceValidity.length > 0);
    assert.ok(afterFirst.evidenceValidity.every((valid) => valid === false));
  }
}

function prepareStageHome(root, index, stage) {
  const home = path.join(root, `${index}-${stage}`);
  mkdirSync(path.join(home, "control", "agent"), { recursive: true });
  writeFileSync(path.join(home, "projects.yaml"), 'schemaVersion: "0.1"\nprojects: []\n', { encoding: "utf8", mode: 0o600 });
  writeFileSync(
    path.join(home, "control", "agent", "auth.json"),
    `${JSON.stringify({ upstream: { type: "api_key", key: "a27-isolated-not-a-real-credential" } })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return home;
}

async function runStage(stage, index, root) {
  const home = prepareStageHome(root, index, stage);
  const seeded = seedStage(home, stage, index);
  const port = await freePort();
  let brokerPort = await freePort();
  while (brokerPort === port) brokerPort = await freePort();
  const pipeName = `\\\\.\\pipe\\pi-superagent-a27-${process.pid}-${index}`;
  const firstProcess = await startAndStop(home, port, brokerPort, pipeName);
  const afterFirst = snapshot(home, seeded.ticketId);
  assertTransition(stage, seeded, afterFirst);
  await new Promise((resolve) => setTimeout(resolve, 16_000));
  const secondProcess = await startAndStop(home, port, brokerPort, pipeName);
  const afterSecond = snapshot(home, seeded.ticketId);
  assert.deepEqual(afterSecond.usage, afterFirst.usage);
  assert.equal(afterSecond.state, afterFirst.state);
  assert.equal(afterSecond.activeAssignmentId, null);
  return {
    stage,
    stageStateSeeded: true,
    restartExecuted: true,
    realModelOrWorkerExecuted: false,
    seeded,
    expectedRecoveryState: stage === "verification" ? "FAILED" : "INTERRUPTED",
    afterFirst,
    afterSecond,
    accountingUnchangedAcrossRestarts:
      JSON.stringify(afterFirst.usage) === JSON.stringify(afterSecond.usage)
      && afterFirst.state === afterSecond.state,
    processRuns: { first: firstProcess, second: secondProcess },
  };
}

async function runProbe() {
  if (seedOnly) {
    // Refuse rather than emit an artifact that looks like target evidence: this pass restarts nothing.
    if (evidenceLevel === "production") {
      writeResult({
        status: "NOT_RUN",
        reason: "PI_SUPERAGENT_A27_SEED_ONLY writes fixture state only and can never be production A27 evidence.",
      });
      return;
    }
    const root = mkdtempSync(path.join(tmpdir(), `superagent-a27-seed-${evidenceLevel}-`));
    try {
      const stages = [];
      for (const [index, stage] of ["model", "tool", "wait", "verification"].entries()) {
        const home = prepareStageHome(root, index + 1, stage);
        const seeded = seedStage(home, stage, index + 1);
        stages.push({ stage, stageStateSeeded: true, seeded });
      }
      writeResult({
        status: "PASS",
        matrix: [{ id: "A27", status: "PASS" }],
        seedOnly: true,
        stages,
        notes: [
          "Seed-only pass: the same four stage fixtures the graded probe writes, written through the real Store.",
          "No ControlPlane process was started and no restart was performed, so this is not A27 evidence.",
        ],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    return;
  }
  if (evidenceLevel === "production" && !currentHostIsApproved()) {
    writeResult({
      status: "NOT_RUN",
      reason: offTargetReason("A27"),
    });
    return;
  }
  const root = mkdtempSync(path.join(tmpdir(), `superagent-a27-${evidenceLevel}-`));
  try {
    const stages = [];
    for (const [index, stage] of ["model", "tool", "wait", "verification"].entries()) {
      stages.push(await runStage(stage, index + 1, root));
    }
    writeResult({
      status: "PASS",
      matrix: [{ id: "A27", status: "PASS" }],
      stages,
      notes: [
        "Every stage used a separate temporary database, loopback ControlPlane port, Broker port, and named pipe.",
        "The stage label is persisted fixture state; model and tool processes are not claimed as executed by this probe.",
        "Each isolated ControlPlane process performed a real startup, interruptActive() recovery pass, and shutdown.",
      ],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

runProbe().catch((error) => {
  writeResult({
    status: "FAIL",
    reason: error instanceof Error ? error.message : String(error),
  });
});
