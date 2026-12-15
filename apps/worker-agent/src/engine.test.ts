import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMandate, sha256, type TaskContract, type WorkerJobStatus } from "@superagent/contracts";
import { describe, it } from "vitest";
import { scopedWorkerEnvironment } from "./environment.js";
import { commandEnvironmentDigest } from "./gate.js";
import { WorkerEngine } from "./engine.js";
import { OperationStore } from "./protocol.js";

const jobHostExecutable = process.platform === "win32" ? "powershell.exe" : process.execPath;

describe("worker input observation", () => {
  it("registers a delivered Input before the prompt so turn callbacks preserve OBSERVED/ACTED", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-engine-"));
    const engine = new WorkerEngine(home, new OperationStore(home));
    const assignmentId = randomUUID();
    const ticketId = "T-ENGINE-INPUT";
    const approvalHash = "a".repeat(64);
    const current = {
      workerSlot: "worker-1",
      agentNodeId: null,
      agentMode: "worker" as const,
      ticketId,
      assignmentId,
      leaseGeneration: 1,
      approvalHash,
      workspacePath: home,
      workspaceDigest: "b".repeat(64),
      mandatePath: path.join(home, "mandate.json"),
      commandRuntimePath: path.join(home, "runtime.json"),
      state: "RUNNING" as const,
      role: "Worker" as const,
      sessionPath: null,
      sessionCursor: null,
      pendingActions: [],
      inputs: [] as Array<{ id: string; body: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>,
      assistantText: null,
      error: null,
    };
    (engine as unknown as { currents: Map<string, typeof current> }).currents.set("worker-1", current);
    let stateVisibleAtTurnStart: string | undefined;
    let promptCalls = 0;
    (engine as unknown as { rpcs: Map<string, { prompt: (prompt: string) => Promise<void> }> }).rpcs.set("worker-1", {
      prompt: async () => {
        promptCalls += 1;
        stateVisibleAtTurnStart = current.inputs[0]?.state;
        if (current.inputs[0]) current.inputs[0].state = "OBSERVED";
        if (current.inputs[0]) current.inputs[0].state = "ACTED";
      },
    });
    const request = {
      schemaVersion: "0.2" as const,
      type: "deliverInput" as const,
      operationId: randomUUID(),
      ticketId,
      assignmentId,
      leaseGeneration: 1,
      workerSlot: "worker-1",
      inputId: "IN-ENGINE-INPUT",
      body: "Apply the observed follow-up",
      approvalHash,
    };

    await (engine as unknown as { deliverInput: (value: typeof request) => Promise<unknown> }).deliverInput(request);
    assert.equal(stateVisibleAtTurnStart, "DELIVERED");
    assert.equal(current.inputs[0]?.state, "ACTED");

    await (engine as unknown as { deliverInput: (value: typeof request) => Promise<unknown> }).deliverInput({ ...request, operationId: randomUUID() });
    assert.equal(promptCalls, 1);
  });
  it("keeps four named pipe slots isolated by Assignment and lease generation", () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-engine-slots-"));
    const engine = new WorkerEngine(home, new OperationStore(home));
    const currents = (engine as unknown as { currents: Map<string, unknown> }).currents;
    const first = {
      workerSlot: "worker-1", agentNodeId: null, agentMode: "worker", ticketId: "T-1", assignmentId: randomUUID(), leaseGeneration: 1,
      workspacePath: home, workspaceDigest: "b".repeat(64), mandatePath: path.join(home, "m1.json"),
      commandRuntimePath: path.join(home, "r1.json"), state: "RUNNING", role: "Worker",
      sessionPath: null, sessionCursor: null, pendingActions: [], inputs: [], assistantText: null, error: null,
    };
    const slots = Array.from({ length: 4 }, (_, index) => ({
      ...first,
      workerSlot: `worker-${index + 1}`,
      ticketId: `T-${index + 1}`,
      assignmentId: randomUUID(),
      leaseGeneration: index + 1,
    }));
    for (const slot of slots) currents.set(slot.workerSlot, slot);
    const request = (value: typeof first) => ({
      schemaVersion: "0.2" as const, type: "status" as const, operationId: randomUUID(),
      ticketId: value.ticketId, assignmentId: value.assignmentId, leaseGeneration: value.leaseGeneration,
      workerSlot: value.workerSlot,
    });
    const statuses = slots.map((slot) =>
      (engine as unknown as { status: (value: ReturnType<typeof request>) => { assignmentId: string } }).status(request(slot)));
    assert.deepEqual(statuses.map((status) => status.assignmentId), slots.map((slot) => slot.assignmentId));
    assert.throws(() => (engine as unknown as { status: (value: ReturnType<typeof request>) => unknown }).status({
      ...request(slots[1]!), leaseGeneration: 1,
    }), /stale/);
  });
  it("wakes a completed Pi RPC without inventing a mailbox Input", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-engine-wake-"));
    const engine = new WorkerEngine(home, new OperationStore(home));
    const assignmentId = randomUUID();
    const approvalHash = "a".repeat(64);
    const current = {
      workerSlot: "worker-1", agentNodeId: randomUUID(), agentMode: "worker" as const,
      ticketId: "T-ENGINE-WAKE", assignmentId, leaseGeneration: 1, approvalHash,
      workspacePath: home, workspaceDigest: "b".repeat(64),
      mandatePath: path.join(home, "mandate.json"), commandRuntimePath: path.join(home, "runtime.json"),
      state: "COMPLETED" as const, role: "Worker" as const,
      sessionPath: "session.jsonl", sessionCursor: "cursor", pendingActions: [],
      inputs: [] as Array<{ id: string; body: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>,
      assistantText: "initial turn", error: null,
    };
    (engine as unknown as { currents: Map<string, typeof current> }).currents.set("worker-1", current);
    let prompt = "";
    let behavior: string | undefined;
    (engine as unknown as { rpcs: Map<string, { prompt: (value: string, mode?: string) => Promise<void> }> }).rpcs.set("worker-1", {
      prompt: async (value: string, mode?: string) => { prompt = value; behavior = mode; },
    });

    const result = await engine.handle({
      schemaVersion: "0.2", type: "wakeAgent", operationId: randomUUID(),
      ticketId: current.ticketId, assignmentId, leaseGeneration: 1, workerSlot: "worker-1",
      approvalHash, reason: "All child work settled.",
    });

    assert.deepEqual(result, { acknowledged: true });
    assert.equal(current.state, "RUNNING");
    assert.equal(current.inputs.length, 0);
    assert.match(prompt, /^\[SUPERAGENT_WAKE\]/);
    assert.match(prompt, /All child work settled/);
    assert.equal(behavior, "followUp");
  });
  it("queues a wake without clearing WAITING_USER when the approval arrives concurrently", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-engine-wake-user-"));
    const engine = new WorkerEngine(home, new OperationStore(home));
    const assignmentId = randomUUID();
    const approvalHash = "a".repeat(64);
    const current = {
      workerSlot: "worker-1", agentNodeId: randomUUID(), agentMode: "worker" as const,
      ticketId: "T-ENGINE-WAKE-USER", assignmentId, leaseGeneration: 1, approvalHash,
      workspacePath: home, workspaceDigest: "b".repeat(64),
      mandatePath: path.join(home, "mandate.json"), commandRuntimePath: path.join(home, "runtime.json"),
      state: "WAITING_USER" as const, role: "Worker" as const,
      sessionPath: "session.jsonl", sessionCursor: "cursor", pendingActions: [],
      inputs: [] as Array<{ id: string; body: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>,
      assistantText: null, error: null,
    };
    (engine as unknown as { currents: Map<string, typeof current> }).currents.set("worker-1", current);
    let behavior: string | undefined;
    (engine as unknown as { rpcs: Map<string, { prompt: (value: string, mode?: string) => Promise<void> }> }).rpcs.set("worker-1", {
      prompt: async (_value: string, mode?: string) => { behavior = mode; },
    });

    const result = await engine.handle({
      schemaVersion: "0.2", type: "wakeAgent", operationId: randomUUID(),
      ticketId: current.ticketId, assignmentId, leaseGeneration: 1, workerSlot: "worker-1",
      approvalHash, reason: "All child work settled.",
    });

    assert.deepEqual(result, { acknowledged: true });
    assert.equal(current.state, "WAITING_USER");
    assert.equal(behavior, "followUp");
  });
});

describe("worker background jobs", () => {
  it("runs an approved Job under the Job Object host and captures a hashed log", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-job-"));
    const workspace = path.join(home, "workspace");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const script = path.join(workspace, "src", "job.mjs");
    writeFileSync(script, "console.log('background-job-ok');\n");
    const workerEnvironment = {
      PATH: process.env.PATH ?? "",
      PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
      SYSTEMROOT: process.env.SystemRoot ?? "C:\\Windows",
      COMSPEC: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    };
    const command = { id: "job", label: "Job", executable: process.execPath, args: ["src/job.mjs"], timeoutMs: 30_000 };
    const contract: TaskContract = {
      schemaVersion: "0.1", ticketId: "T-JOB", projectId: "demo", goal: "Run a background Job", audience: "Operators",
      includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [command],
      acceptance: [{ id: "A1", text: "Job completes", required: true }], baseCommit: "a".repeat(40), policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
    const mandatePath = path.join(home, "mandate.json");
    const runtimePath = path.join(home, "runtime.json");
    const scoped = scopedWorkerEnvironment(home, workerEnvironment);
    const scriptDigest = createHash("sha256").update(script).update("\0").update(readFileSync(script)).update("\0").digest("hex");
    writeFileSync(mandatePath, JSON.stringify(mandate));
    writeFileSync(runtimePath, JSON.stringify([{
      commandId: command.id, executablePath: process.execPath,
      executableSha256: sha256(readFileSync(process.execPath)), cwd: workspace,
      environmentDigest: commandEnvironmentDigest(command, scoped), scriptDigest, scriptPaths: [script],
    }]));
    const engine = new WorkerEngine(home, new OperationStore(home));
    const assignmentId = randomUUID();
    const agentNodeId = randomUUID();
    const current = {
      workerSlot: "worker-1", agentNodeId, agentMode: "worker" as const,
      ticketId: "T-JOB", assignmentId, leaseGeneration: 1, approvalHash: mandate.approvalHash,
      workspacePath: workspace, workspaceDigest: "b".repeat(64), mandatePath, commandRuntimePath: runtimePath,
      state: "RUNNING" as const, role: "Worker" as const, sessionPath: null, sessionCursor: null,
      pendingActions: [], inputs: [] as Array<{ id: string; body: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>,
      assistantText: null, error: null,
    };
    (engine as unknown as { currents: Map<string, typeof current> }).currents.set("worker-1", current);
    const jobId = randomUUID();
    const logPath = path.join(home, "jobs", `${jobId}.log`);
    const started = await engine.handle({
      schemaVersion: "0.2", type: "startJob", operationId: randomUUID(),
      ticketId: current.ticketId, assignmentId, leaseGeneration: 1, workerSlot: "worker-1", agentNodeId,
      approvalHash: mandate.approvalHash, jobId, commandId: command.id, workspacePath: workspace,
      mandatePath, commandRuntimePath: runtimePath, logPath, timeoutMs: 30_000,
      powerShellExecutable: jobHostExecutable, workerHome: home, workerEnvironment,
    }) as WorkerJobStatus;
    assert.equal(started.state, "RUNNING");
    let status = started;
    const deadline = Date.now() + 20_000;
    while (status.state === "RUNNING" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = await engine.handle({
        schemaVersion: "0.2", type: "jobStatus", operationId: randomUUID(),
        ticketId: current.ticketId, assignmentId, leaseGeneration: 1, workerSlot: "worker-1", jobId,
      }) as WorkerJobStatus;
    }
    assert.equal(status.state, "COMPLETED", `${status.error ?? ""}\n${readFileSync(logPath, "utf8")}`);
    assert.equal(status.exitCode, 0);
    assert.match(readFileSync(logPath, "utf8"), /background-job-ok/);
    assert.match(status.logSha256 ?? "", /^[a-f0-9]{64}$/);
  }, 30_000);
});

async function realJobFixture(jobScript: string, grandchildScript?: string) {
  const home = mkdtempSync(path.join(tmpdir(), "superagent-job-tree-"));
  const workspace = path.join(home, "workspace");
  mkdirSync(path.join(workspace, "src"), { recursive: true });
  const script = path.join(workspace, "src", "job.mjs");
  writeFileSync(script, jobScript);
  if (grandchildScript) writeFileSync(path.join(workspace, "src", "grandchild.mjs"), grandchildScript);
  const workerEnvironment = {
    PATH: process.env.PATH ?? "",
    PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
    SYSTEMROOT: process.env.SystemRoot ?? "C:\\Windows",
    COMSPEC: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
  };
  const command = { id: "job", label: "Job", executable: process.execPath, args: ["src/job.mjs"], timeoutMs: 30_000 };
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: "T-JOB-TREE", projectId: "demo", goal: "Run a real background job tree", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [command],
    acceptance: [{ id: "A1", text: "Job lifecycle is observable", required: true }], baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  const mandatePath = path.join(home, "mandate.json");
  const runtimePath = path.join(home, "runtime.json");
  const scoped = scopedWorkerEnvironment(home, workerEnvironment);
  const scriptDigest = createHash("sha256").update(script).update("\0").update(readFileSync(script)).update("\0").digest("hex");
  writeFileSync(mandatePath, JSON.stringify(mandate));
  writeFileSync(runtimePath, JSON.stringify([{
    commandId: command.id, executablePath: process.execPath,
    executableSha256: sha256(readFileSync(process.execPath)), cwd: workspace,
    environmentDigest: commandEnvironmentDigest(command, scoped), scriptDigest, scriptPaths: [script],
  }]));
  const engine = new WorkerEngine(home, new OperationStore(home));
  const assignmentId = randomUUID();
  const agentNodeId = randomUUID();
  const current = {
    workerSlot: "worker-1", agentNodeId, agentMode: "worker" as const,
    ticketId: "T-JOB-TREE", assignmentId, leaseGeneration: 1, approvalHash: mandate.approvalHash,
    workspacePath: workspace, workspaceDigest: "b".repeat(64), mandatePath, commandRuntimePath: runtimePath,
    state: "RUNNING" as const, role: "Worker" as const, sessionPath: null, sessionCursor: null,
    pendingActions: [], inputs: [] as Array<{ id: string; body: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>,
    assistantText: null, error: null,
  };
  (engine as unknown as { currents: Map<string, typeof current> }).currents.set("worker-1", current);
  const jobId = randomUUID();
  const logPath = path.join(home, "jobs", `${jobId}.log`);
  const requestBase = {
    schemaVersion: "0.2" as const,
    ticketId: current.ticketId,
    assignmentId,
    leaseGeneration: 1,
    workerSlot: "worker-1",
    jobId,
  };
  const start = async (timeoutMs: number) => await engine.handle({
    ...requestBase, type: "startJob", operationId: randomUUID(), agentNodeId,
    approvalHash: mandate.approvalHash, commandId: command.id, workspacePath: workspace,
    mandatePath, commandRuntimePath: runtimePath, logPath, timeoutMs,
    powerShellExecutable: jobHostExecutable, workerHome: home, workerEnvironment,
  }) as WorkerJobStatus;
  const status = async () => await engine.handle({
    ...requestBase, type: "jobStatus", operationId: randomUUID(),
  }) as WorkerJobStatus;
  const stop = async () => await engine.handle({
    ...requestBase, type: "stopJob", operationId: randomUUID(),
  }) as WorkerJobStatus;
  return { engine, start, status, stop, logPath, workspace, requestBase };
}

/**
 * Waits, with a deadline, for a file the job itself is expected to create. This replaces a fixed 500 ms
 * sleep that assumed the spawned job would reach its first write within that window; the assumption held
 * when the host was warm and failed when it was not, which made the suite's Linux result depend on machine
 * load rather than on behaviour. The assertions downstream are unchanged: the file must still exist, still
 * parse, and the pids in it must still be dead.
 */
async function waitForFile(file: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(file)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Signal 0 only reports existence, so EPERM counts as alive and ESRCH does not. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Waits until a pid is observed running. Without this, "the child is dead after stop" can pass because the
 * child never lived, which is a weaker claim than the one the Job Object test exists to make.
 */
async function waitForProcess(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (processAlive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForTerminal(
  fixture: Awaited<ReturnType<typeof realJobFixture>>,
): Promise<WorkerJobStatus> {
  let current = await fixture.status();
  const deadline = Date.now() + 20_000;
  while (current.state === "RUNNING" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    current = await fixture.status();
  }
  return current;
}

describe("background Job timeout and process-tree cleanup", () => {
  it("times out and terminates the process tree without a late marker", async () => {
    const jobScript = `
import { spawn } from "node:child_process";
spawn(process.execPath, ["src/grandchild.mjs"], { stdio: "ignore" });
setInterval(() => {}, 1000);
`;
    const grandchildScript = `
import { writeFileSync } from "node:fs";
setTimeout(() => writeFileSync("src/late-timeout-marker.txt", "late"), 5000);
setTimeout(() => process.exit(0), 5200);
`;
    const fixture = await realJobFixture(jobScript, grandchildScript);
    assert.equal((await fixture.start(1500)).state, "RUNNING");
    const completed = await waitForTerminal(fixture);
    assert.equal(completed.state, "TIMED_OUT", completed.error ?? "");
    assert.match(completed.logSha256 ?? "", /^[a-f0-9]{64}$/);
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.equal(existsSync(path.join(fixture.workspace, "src", "late-timeout-marker.txt")), false);
  }, 30_000);

  it("stops the Job Object process tree and retains a hashable log", async () => {
    const jobScript = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["src/grandchild.mjs"], { stdio: "ignore" });
writeFileSync("src/job-pids.json", JSON.stringify({ parent: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`;
    const grandchildScript = `
import { writeFileSync } from "node:fs";
setTimeout(() => writeFileSync("src/late-stop-marker.txt", "late"), 5000);
setTimeout(() => process.exit(0), 5200);
`;
    const fixture = await realJobFixture(jobScript, grandchildScript);
    assert.equal((await fixture.start(30_000)).state, "RUNNING");
    const pidsPath = path.join(fixture.workspace, "src", "job-pids.json");
    // Wait for the job to reach the line that records its own pids, so the stop is exercised on a live
    // tree rather than on whichever side of a stopwatch the child happened to land.
    assert.ok(await waitForFile(pidsPath), `the job never wrote ${pidsPath}; it did not reach its first write`);
    const observed = JSON.parse(readFileSync(pidsPath, "utf8")) as { parent: number; child: number };
    assert.ok(await waitForProcess(observed.parent), `the Job parent PID ${observed.parent} was never observed running`);
    assert.ok(await waitForProcess(observed.child), `the Job child PID ${observed.child} was never observed running, so killing the tree would prove nothing`);
    const stopped = await fixture.stop();
    assert.equal(stopped.state, "STOPPED");
    assert.match(stopped.logSha256 ?? "", /^[a-f0-9]{64}$/);
    const pids = JSON.parse(readFileSync(pidsPath, "utf8")) as {
      parent: number;
      child: number;
    };
    assert.equal(processAlive(pids.parent), false, `Job parent PID ${pids.parent} is still alive.`);
    assert.equal(processAlive(pids.child), false, `Job child PID ${pids.child} is still alive.`);
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.equal(existsSync(path.join(fixture.workspace, "src", "late-stop-marker.txt")), false);
  }, 30_000);
});

describe("background Job restart fencing", () => {
  it("marks a persisted RUNNING Job FAILED after restart and never replays it", () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-job-restart-"));
    const stateDir = path.join(home, "superagent-state");
    mkdirSync(stateDir, { recursive: true });
    const jobId = randomUUID();
    const logPath = path.join(home, "jobs", `${jobId}.log`);
    mkdirSync(path.dirname(logPath), { recursive: true });
    writeFileSync(logPath, "persisted-output-before-restart\n");
    const record = {
      jobId, ticketId: "T-JOB-RESTART", assignmentId: randomUUID(), agentNodeId: randomUUID(), workerSlot: "worker-1",
      state: "RUNNING", pid: 999999, logPath, logSha256: null, exitCode: null, error: null,
      startedAt: new Date().toISOString(), endedAt: null, requestPath: path.join(home, "request.json"),
    };
    writeFileSync(path.join(stateDir, "jobs.json"), JSON.stringify({ [jobId]: record }));

    const restarted = new WorkerEngine(home, new OperationStore(home));
    const restored = (restarted as unknown as {
      jobs: Map<string, { state: string; error: string; logSha256: string | null }>;
    }).jobs.get(jobId);

    assert.equal(restored?.state, "FAILED");
    assert.match(restored?.error ?? "", /not replayed/);
    assert.equal(
      restored?.logSha256,
      createHash("sha256").update(readFileSync(logPath)).digest("hex"),
    );
  });
});

// The durability defect measured on 2026-11-29: an S24 crash landed inside the slot-state write and left
// `worker-home/superagent-state/slots.json` at 0 bytes. The reader then correctly refused automatic recovery, so
// the Worker had destroyed its own recoverability by being killed at an unlucky moment rather than by genuine
// corruption. These cases pin the fix: the live file is replaced by rename, never written in place.
describe("slot state persistence survives a kill mid-write", () => {
  const slotFixture = (state: string) => JSON.stringify({
    "worker-1": {
      workerSlot: "worker-1", agentNodeId: null, agentMode: "worker", agentRole: "standard", executor: "pi",
      profileId: null, profile: null, executorUsage: null, allowedRoots: [], inputs: [],
      ticketId: "T-ATOM", assignmentId: randomUUID(), leaseGeneration: 1, approvalHash: "a".repeat(64),
      workspacePath: "/tmp", workspaceDigest: "b".repeat(64), mandatePath: "/tmp/m.json",
      commandRuntimePath: "/tmp/r.json", state, error: null,
    },
  });

  it("still refuses to guess when a torn file reaches it", () => {
    // The fail-closed behaviour is the point of the reader, so the fix must not soften it: a truncated file
    // stays an outright refusal rather than becoming an implicit "no slots".
    const home = mkdtempSync(path.join(tmpdir(), "superagent-torn-"));
    const stateDir = path.join(home, "superagent-state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "slots.json"), "");
    assert.throws(
      () => new WorkerEngine(home, new OperationStore(home)),
      /Worker slot state is unreadable; refusing automatic recovery\./,
    );
  });

  it("persists through a rename and leaves no temporary litter behind", () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-atomic-"));
    const stateDir = path.join(home, "superagent-state");
    mkdirSync(stateDir, { recursive: true });
    const slotsFile = path.join(stateDir, "slots.json");
    writeFileSync(slotsFile, slotFixture("RUNNING"));

    new WorkerEngine(home, new OperationStore(home));

    const stored = JSON.parse(readFileSync(slotsFile, "utf8")) as Record<string, { state: string }>;
    const first = stored["worker-1"];
    assert.ok(first, `worker-1 survived the round trip, got keys ${Object.keys(stored).join(", ")}`);
    assert.equal(first.state, "STOPPED", "the restart fence must still be written");
    const litter = readdirSync(stateDir).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(litter, [], `a completed persist must leave no temp file, found ${litter.join(", ")}`);
  });

  it("leaves the live file byte-for-byte untouched when the atomic step fails", () => {
    // A directory occupying the temp path makes the write fail before any rename, which is the same observable
    // situation as a kill between the two syscalls: whatever the live file held beforehand has to survive.
    const home = mkdtempSync(path.join(tmpdir(), "superagent-rename-fail-"));
    const stateDir = path.join(home, "superagent-state");
    mkdirSync(stateDir, { recursive: true });
    const slotsFile = path.join(stateDir, "slots.json");
    const original = slotFixture("RUNNING");
    writeFileSync(slotsFile, original);
    mkdirSync(`${slotsFile}.${process.pid}.tmp`);

    assert.throws(() => new WorkerEngine(home, new OperationStore(home)));
    assert.equal(readFileSync(slotsFile, "utf8"), original, "a failed persist must not disturb the live state file");
  });
});
