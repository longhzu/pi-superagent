import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { runDirectory } from "./harness-env.mjs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as yamlStringify } from "yaml";
import { IS_WINDOWS, startPosixWorkerHost, waitForWorkerEndpoint } from "./m2-worker-host.mjs";
import { candidateIdentity } from "./m4-gate-runner.mjs";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const nodeExecutable = process.env.PI_SUPERAGENT_NODE ?? process.execPath;
const powerShellExecutable = process.env.PI_SUPERAGENT_POWERSHELL
  ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const runId = process.env.PI_SUPERAGENT_S23_RUN_ID
  ?? `m2-s23-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
const runRoot = runDirectory({
  env: process.env,
  label: "m2-s23-live-cancel-tree",
  variable: "PI_SUPERAGENT_S23_RUN_DIR",
  companions: ["PI_SUPERAGENT_S23_RUN_ID"],
  fallback: () => path.join(tmpdir(), "psa-s23", runId.slice(-12)),
});
const resultPath = path.join(runRoot, "s23-live-cancel-tree-result.json");
// Recursive mkdir through a Windows junction can fail with ENOENT; publish via the resolved real path.
const publishedResultPath = path.join(realpathSync(productRoot), "artifacts", "candidate-m2", runId, "s23-live-cancel-tree-result.json");
let activeWorkerHost = null;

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

async function waitFor(check, description, timeoutMs = 30_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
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

function createRepository(runDirectory) {
  const sourcePath = path.join(runDirectory, "source");
  mkdirSync(path.join(sourcePath, "src"), { recursive: true });
  mkdirSync(path.join(sourcePath, "scripts"), { recursive: true });
  writeFileSync(path.join(sourcePath, "src", "message.txt"), "cancel-tree\n");
  writeFileSync(path.join(sourcePath, "scripts", "job-tree.mjs"), `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(process.env.M2_CANCEL_PID_FILE, JSON.stringify({ parent: process.pid, child: child.pid }));
console.log(JSON.stringify({ job: "cancel-tree", parent: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`);
  git(["init", "--initial-branch=main"], sourcePath);
  git(["config", "user.name", "M2 S23 Acceptance"], sourcePath);
  git(["config", "user.email", "m2-s23@localhost"], sourcePath);
  git(["config", "core.hooksPath", "NUL"], sourcePath);
  git(["add", "--", "src/message.txt", "scripts/job-tree.mjs"], sourcePath);
  git(["commit", "--no-verify", "-m", "Initial S23 cancellation fixture"], sourcePath);
  return { sourcePath, baseCommit: git(["rev-parse", "HEAD"], sourcePath) };
}

function projectConfig(sourcePath, runDirectory) {
  return {
    id: "m2-s23",
    name: "M2 S23 Live Cancel Tree",
    sourcePath,
    policyVersion: "m2-s23-v1",
    allowedRoots: ["src"],
    commands: [{
      id: "job-tree",
      label: "Run a stoppable process tree",
      executable: nodeExecutable,
      args: ["scripts/job-tree.mjs"],
      timeoutMs: 120_000,
      verifyOnDelivery: false,
      env: { M2_CANCEL_PID_FILE: path.join(runDirectory, "cancel-job-pids.json") },
    }, {
      id: "verify",
      label: "Verify the fixture",
      executable: nodeExecutable,
      args: ["-e", "process.exit(0)"],
      timeoutMs: 30_000,
    }],
    activeMinutes: 30,
    repairRounds: 3,
    tokenLimit: 200_000,
  };
}

async function main() {
  if (existsSync(runRoot)) rmSync(runRoot, { recursive: true, force: true });
  mkdirSync(runRoot, { recursive: true });
  const fixture = createRepository(runRoot);
  const project = projectConfig(fixture.sourcePath, runRoot);
  const projectsPath = path.join(runRoot, "config", "projects.yaml");
  mkdirSync(path.dirname(projectsPath), { recursive: true });
  writeFileSync(projectsPath, yamlStringify({ schemaVersion: "0.1", projects: [project] }));

  const controlHome = path.join(runRoot, "control-home");
  const workerHome = path.join(runRoot, "worker-home");
  const brokerPort = "4368";
  const pipeName = `pi-superagent-m2-s23-${randomUUID()}`;
  const pipePath = IS_WINDOWS ? `\\\\.\\pipe\\${pipeName}` : path.join(runRoot, `${pipeName}.sock`);
  const configEnv = {
    ...process.env,
    PI_SUPERAGENT_HOME: controlHome,
    PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: "4367",
    PI_SUPERAGENT_BROKER_PORT: brokerPort,
    PI_SUPERAGENT_WORKER_SLOTS: "4",
    PI_SUPERAGENT_WORKER_PIPE: pipePath,
    PI_SUPERAGENT_WORKER_HOME: workerHome,
    PI_SUPERAGENT_NODE: nodeExecutable,
    PI_SUPERAGENT_GIT: "git",
    PI_SUPERAGENT_POWERSHELL: powerShellExecutable,
  };

  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { loadConfig } = await importProduct("apps/server/dist/config.js");
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const { NamedPipeWorkerClient } = await importProduct("apps/server/dist/worker/worker-client.js");
  const { WorkspaceManager } = await importProduct("apps/server/dist/workspace/workspace-manager.js");
  const { AgentSupervisor } = await importProduct("apps/server/dist/agents/agent-supervisor.js");
  const config = loadConfig({ rootDir: productRoot, env: configEnv });
  for (const directory of [config.controlDir, config.dataDir, config.workDir, config.evidenceDir, workerHome]) {
    mkdirSync(directory, { recursive: true });
  }

  const store = new Store(path.join(config.dataDir, "control.db"));
  let workerHost = null;
  let workerOutput = "";
  try {
    store.setFeatureFlag("dynamicSubagents", true);
    store.acquireLease("control-plane", randomUUID(), 60_000);
    const event = {
      id: randomUUID(),
      sourceKind: "local_panel",
      sourceInstanceId: "m2-s23",
      receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" },
      requestText: "Cancel one live Agent tree and its running background Job.",
      metadata: {},
    };
    const ticket = store.receiveEvent(event);
    const proposal = {
      goal: event.requestText,
      audience: "Operators",
      includedScope: ["src"],
      excludedScope: [],
      allowedRoots: ["src"],
      commandIds: ["job-tree", "verify"],
      acceptance: [{ id: "A1", text: "Cancellation cleans the full tree and process tree", required: true }],
      risks: [],
      ambiguities: [],
      steps: ["Start tree", "Start Job", "Cancel parent", "Verify cleanup"],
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
      baseCommit: fixture.baseCommit,
      policyVersion: project.policyVersion,
      budget: {
        activeMinutes: 30,
        repairRounds: 3,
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
      confirmedBy: "Administrator",
      confirmedAt: new Date().toISOString(),
    });
    store.saveContractAndQueue(mandate);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
    store.openBudgetSegment(ticket.id, assignment.id);
    store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
    store.updateAssignment(assignment.id, { state: "RUNNING" });

    const workspaces = new WorkspaceManager(config);
    const parentWorkspace = await workspaces.prepare(mandate, project);
    store.updateTask(ticket.id, { workspacePath: parentWorkspace.workspacePath });
    store.updateAssignment(assignment.id, { workspaceDigest: parentWorkspace.workspaceDigest });
    const root = store.createAgentNode({
      ticketId: ticket.id,
      parentAgentId: null,
      parentAssignmentId: assignment.id,
      workerSlot: "worker-1",
      mode: "write",
      depth: 0,
      leaseGeneration: assignment.leaseGeneration,
      goal: "Own the live cancellation tree.",
      allowedRoots: ["src"],
    });
    store.updateAgentNode(root.id, {
      state: "RUNNING",
      workspacePath: parentWorkspace.workspacePath,
      workspaceDigest: parentWorkspace.workspaceDigest,
      baselineHead: fixture.baseCommit,
    });
    const child = store.createAgentNode({
      ticketId: ticket.id,
      parentAgentId: root.id,
      parentAssignmentId: assignment.id,
      workerSlot: "worker-2",
      mode: "write",
      depth: 1,
      leaseGeneration: assignment.leaseGeneration,
      goal: "Run beneath the live parent.",
      allowedRoots: ["src"],
    });
    const childWorkspace = await workspaces.prepareAgentWorkspace(mandate, project, child.id, {
      parentAgentId: null,
      parentWorkspacePath: parentWorkspace.workspacePath,
      allowedRoots: ["src"],
    });
    store.updateAgentNode(child.id, {
      state: "RUNNING",
      workspacePath: childWorkspace.workspacePath,
      workspaceDigest: childWorkspace.workspaceDigest,
      baselineHead: childWorkspace.baselineHead,
    });
    const grandchild = store.createAgentNode({
      ticketId: ticket.id,
      parentAgentId: child.id,
      parentAssignmentId: assignment.id,
      workerSlot: "worker-3",
      mode: "write",
      depth: 2,
      leaseGeneration: assignment.leaseGeneration,
      goal: "Own the running background Job.",
      allowedRoots: ["src"],
    });
    const grandchildWorkspace = await workspaces.prepareAgentWorkspace(mandate, project, grandchild.id, {
      parentAgentId: child.id,
      parentWorkspacePath: childWorkspace.workspacePath,
      allowedRoots: ["src"],
    });
    store.updateAgentNode(grandchild.id, {
      state: "RUNNING",
      workspacePath: grandchildWorkspace.workspacePath,
      workspaceDigest: grandchildWorkspace.workspaceDigest,
      baselineHead: grandchildWorkspace.baselineHead,
    });

    const workerHostScript = path.join(productRoot, "apps", "worker-agent", "scripts", "worker-host.ps1");
    const servicePath = path.join(productRoot, "apps", "worker-agent", "dist", "agent-service.js");
    if (IS_WINDOWS) {
      workerHost = spawn(powerShellExecutable, [
        "-NoProfile",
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
      ], {
        cwd: runRoot,
        windowsHide: true,
        env: { ...process.env, PATH: `C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows` },
        stdio: ["ignore", "pipe", "pipe"],
      });
      workerHost.stdout.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });
      workerHost.stderr.on("data", (chunk) => { workerOutput = `${workerOutput}${chunk}`.slice(-100_000); });
    } else {
      const host = startPosixWorkerHost({ productRoot, runRoot, workerHome, nodeExecutable, endpointName: pipeName });
      workerHost = host.child;
    }
    const getHostOutput = () => workerOutput;
    activeWorkerHost = workerHost;
    // Waiting for an accepting endpoint instead of racing it: a bare ENOENT on 2026-11-26 masked an
    // access-denied worker host, and the run reported a failure that said nothing about the cause.
    await waitForWorkerEndpoint({ endpoint: pipePath, child: workerHost, getOutput: getHostOutput, label: "S23 worker host" });

    const worker = new NamedPipeWorkerClient(pipePath, 60_000);
    const contexts = [
      { node: root, workspace: parentWorkspace },
      { node: child, workspace: childWorkspace },
      { node: grandchild, workspace: grandchildWorkspace },
    ];
    const preparedAt = new Date().toISOString();
    for (const { node, workspace } of contexts) {
      await worker.prepare({
        operationId: randomUUID(),
        ticketId: ticket.id,
        assignmentId: assignment.id,
        leaseGeneration: assignment.leaseGeneration,
        workerSlot: node.workerSlot,
        agentNodeId: node.id,
        agentMode: "worker",
        allowedRoots: node.allowedRoots,
        workspacePath: workspace.workspacePath,
        workspaceDigest: workspace.workspaceDigest,
        mandatePath: workspace.mandatePath,
        commandRuntimePath: workspace.runtimePath,
      });
    }

    const revokedAgents = [];
    let workerStops = 0;
    let jobStops = 0;
    const broker = {
      revokeAgent: (agentNodeId) => revokedAgents.push(agentNodeId),
    };
    const supervisor = new AgentSupervisor(config, store, worker, broker, workspaces, 4);
    const originalWorker = {
      startJob: worker.startJob.bind(worker),
      stopJob: worker.stopJob.bind(worker),
      stop: worker.stop.bind(worker),
    };
    const observedWorker = {
      startJob: originalWorker.startJob,
      stopJob: async (input) => {
        jobStops += 1;
        return await originalWorker.stopJob(input);
      },
      stop: async (input) => {
        workerStops += 1;
        return await originalWorker.stop(input);
      },
    };
    const observedSupervisor = new AgentSupervisor(config, store, observedWorker, broker, workspaces, 4);
    const job = await observedSupervisor.startJob({
      agentNodeId: grandchild.id,
      commandId: "job-tree",
      timeoutMs: 60_000,
    });
    const pidPath = path.join(runRoot, "cancel-job-pids.json");
    const pids = await waitFor(
      () => existsSync(pidPath) ? JSON.parse(readFileSync(pidPath, "utf8")) : null,
      "live background Job PIDs",
      30_000,
    );
    const preCancel = {
      at: preparedAt,
      agents: store.listAgentNodes(ticket.id).map((node) => ({ id: node.id, depth: node.depth, state: node.state, workerSlot: node.workerSlot })),
      job: store.getBackgroundJob(job.id),
      pids,
      activeAgents: store.listActiveAgentNodes(ticket.id).length,
      activeJobs: store.listActiveBackgroundJobs(ticket.id).length,
    };

    const cancellation = await observedSupervisor.cancel(root.id, "Administrator cancelled the live Agent tree.");
    await waitFor(
      () => !processExists(pids.parent) && !processExists(pids.child),
      "cancelled background Job process tree cleanup",
      20_000,
    );
    const postCancel = {
      agents: store.listAgentNodes(ticket.id).map((node) => ({
        id: node.id,
        depth: node.depth,
        state: node.state,
        error: node.error,
      })),
      job: store.getBackgroundJob(job.id),
      activeAgents: store.listActiveAgentNodes(ticket.id).length,
      activeJobs: store.listActiveBackgroundJobs(ticket.id).length,
      workerStatuses: [],
    };
    for (const { node, workspace } of contexts) {
      postCancel.workerStatuses.push(await worker.status({
        ticketId: ticket.id,
        assignmentId: assignment.id,
        leaseGeneration: assignment.leaseGeneration,
        workerSlot: node.workerSlot,
      }).then((status) => ({
        workerSlot: node.workerSlot,
        state: status.state,
        sessionPath: status.sessionPath,
      })).catch((error) => ({
        workerSlot: node.workerSlot,
        state: "UNAVAILABLE",
        error: safeMessage(error),
      })));
    }
    const secondCancellation = await observedSupervisor.cancel(root.id, "Idempotent repeat cancellation.");

    assert.deepEqual(new Set(cancellation.agentNodeIds), new Set([root.id, child.id, grandchild.id]));
    assert.ok(postCancel.agents.every((node) => node.state === "CANCELLED"));
    assert.equal(postCancel.job.state, "STOPPED");
    assert.equal(postCancel.activeAgents, 0);
    assert.equal(postCancel.activeJobs, 0);
    assert.equal(postCancel.workerStatuses.every((status) => status.state === "STOPPED"), true);
    assert.equal(processExists(pids.parent), false);
    assert.equal(processExists(pids.child), false);
    assert.deepEqual(new Set(revokedAgents), new Set([root.id, child.id, grandchild.id]));
    assert.equal(jobStops, 1);
    assert.equal(workerStops, 3);
    assert.deepEqual(new Set(secondCancellation.agentNodeIds), new Set([root.id, child.id, grandchild.id]));
    assert.equal(jobStops, 1);
    assert.equal(workerStops, 3);
    assert.equal(Number(store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE ticket_id=?",
    ).get(ticket.id).count), 3);

    const result = {
      schemaVersion: "0.1",
      collectedAt: new Date().toISOString(),
      candidate: candidateIdentity(productRoot),
      host: process.env.COMPUTERNAME ?? "",
      runId,
      checkId: "S23-LIVE-CANCEL-TREE",
      status: "PASS",
      evidenceKind: "real_worker_service_tree_and_job_process_tree",
      modelExecuted: false,
      ticketId: ticket.id,
      assignmentId: assignment.id,
      rootAgentNodeId: root.id,
      childAgentNodeId: child.id,
      grandchildAgentNodeId: grandchild.id,
      jobId: job.id,
      cancellation,
      secondCancellation,
      preCancel,
      postCancel,
      revokedAgents,
      observedCleanupCalls: { jobs: jobStops, workers: workerStops },
      processTreeTerminated: true,
      hiddenAgentCount: 0,
      notes: [
        "The Agent tree and Worker slots were live before cancellation.",
        "The background Job spawned a real parent/child process tree.",
        "Cancellation fenced all three AgentNodes, stopped the Job first, then stopped all Workers.",
        "A repeated cancellation was idempotent and did not replay cleanup operations.",
        "No model call was needed for this cancellation-tree fault test.",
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
      cancelledAgents: cancellation.agentNodeIds.length,
      jobState: postCancel.job.state,
      processesTerminated: true,
      repeatedCleanupCalls: { jobs: jobStops, workers: workerStops },
    }, null, 2));
  } finally {
    if (workerHost && workerHost.exitCode === null) workerHost.kill();
    activeWorkerHost = null;
    try { store.releaseLease("control-plane", ""); } catch { /* Lease expires with the isolated run. */ }
    store.close();
    if (workerOutput) writeFileSync(path.join(runRoot, "worker-host.log"), workerOutput, { mode: 0o600 });
  }
}

main().catch((error) => {
  if (activeWorkerHost && activeWorkerHost.exitCode === null) activeWorkerHost.kill();
  mkdirSync(runRoot, { recursive: true });
  const failure = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    candidate: candidateIdentity(productRoot),
    runId,
    checkId: "S23-LIVE-CANCEL-TREE",
    status: "FAIL",
    error: safeMessage(error?.stack ?? error),
  };
  writeJson(resultPath, failure);
  writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
  console.error(JSON.stringify({ status: "FAIL", runId, resultPath, error: failure.error }, null, 2));
  process.exitCode = 1;
});
