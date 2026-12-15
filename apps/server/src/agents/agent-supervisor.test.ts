import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createMandate,
  type ProjectPolicy,
  type SourceEvent,
  type TaskContract,
  type WorkerStatus,
} from "@superagent/contracts";
import { stringify } from "yaml";
import { describe, it } from "vitest";
import type { ModelBroker } from "../broker/model-broker.js";
import { loadConfig } from "../config.js";
import { profileSnapshot } from "../models/profile-registry.js";
import { Store } from "../store/store.js";
import type { WorkerControl } from "../worker/worker-client.js";
import { WorkspaceManager } from "../workspace/workspace-manager.js";
import { AgentSupervisor } from "./agent-supervisor.js";

async function fixture(
  status: WorkerStatus,
  options?: { coordinator?: boolean; childExecutor?: "pi" | "codex"; unreachable?: boolean },
) {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-agent-recovery-"));
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  writeFileSync(path.join(source, "src", "a.txt"), "base\n");
  execFileSync("git", ["init"], { cwd: source });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: source });
  execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
  execFileSync("git", ["add", "src/a.txt"], { cwd: source });
  execFileSync("git", ["commit", "-m", "base"], { cwd: source });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
  const project: ProjectPolicy = {
    id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
    activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
  };
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "projects.yaml"), stringify({ schemaVersion: "0.1", projects: [project] }));
  const config = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var") } });
  const store = new Store(path.join(config.dataDir, "control.db"));
  store.setFeatureFlag("dynamicSubagents", true);
  if (options?.coordinator) store.setFeatureFlag("teamOrchestrator", true);
  if (options?.childExecutor === "codex") {
    store.setFeatureFlag("heterogeneousExecutors", true);
    store.setFeatureFlag("codexExecutor", true);
  }
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo",
    receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Recover a scoped subagent without replaying actions", metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const proposal = {
    goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commandIds: ["check"], acceptance: [{ id: "A1", text: "Recovered report is bound", required: true }],
    risks: [], ambiguities: [], steps: ["Delegate", "Recover"],
  };
  store.saveProposal(ticket.id, proposal);
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: project.id, goal: proposal.goal, audience: proposal.audience,
    includedScope: proposal.includedScope, excludedScope: proposal.excludedScope, allowedRoots: proposal.allowedRoots,
    commands: project.commands, acceptance: proposal.acceptance, baseCommit, policyVersion: project.policyVersion,
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({
    mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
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
  const parent = store.createAgentNode({
    ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id, workerSlot: "worker-1",
    mode: options?.coordinator ? "read_only" : "write",
    role: options?.coordinator ? "coordinator" : "standard",
    ...(options?.coordinator ? {
      executor: config.defaultRootProfile.executorKind,
      profileId: config.defaultRootProfile.profileId,
      profile: profileSnapshot(config.defaultRootProfile),
    } : {}),
    depth: 0, leaseGeneration: assignment.leaseGeneration, goal: "Own the recovery test.",
    allowedRoots: ["src"],
  });
  store.updateAgentNode(parent.id, {
    state: "RUNNING", workspacePath: parentWorkspace.workspacePath,
    workspaceDigest: parentWorkspace.workspaceDigest, baselineHead: baseCommit,
  });
  const childProfile = options?.childExecutor === "codex"
    ? profileSnapshot({
      profileId: "codex-usage-test",
      executorKind: "codex",
      purpose: "worker",
      riskTier: "standard",
      requestedModelAlias: "gpt-6-astra",
      resolvedProvider: "custom",
      resolvedModelId: "gpt-6-astra",
      requestedReasoning: "xhigh",
      effectiveReasoning: "xhigh",
      metered: true,
      status: "UNVERIFIED",
      adapterVersion: "codex-exec-1",
    })
    : null;
  const child = store.createAgentNode({
    ticketId: ticket.id, parentAgentId: parent.id, parentAssignmentId: assignment.id, workerSlot: "worker-2",
    mode: status.state === "COMPLETED" ? "write" : "read_only", depth: 1,
    ...(childProfile ? {
      executor: childProfile.executorKind,
      profileId: childProfile.profileId,
      profile: childProfile,
    } : {}),
    leaseGeneration: assignment.leaseGeneration, goal: "Inspect a scoped recovery.",
    allowedRoots: ["src"],
  });
  const childWorkspace = await workspaces.prepareAgentWorkspace(mandate, project, child.id);
  store.updateAgentNode(child.id, {
    state: "RUNNING", workspacePath: childWorkspace.workspacePath,
    workspaceDigest: childWorkspace.workspaceDigest, baselineHead: childWorkspace.baselineHead,
  });
  const stopped: string[] = [];
  const stoppedJobs: string[] = [];
  const revokedAgents: string[] = [];
  const wakeReasons: string[] = [];
  let starts = 0;
  let wakeCalls = 0;
  let parentWorkerState: WorkerStatus["state"] | null = null;
  const worker = {
    prepare: async () => ({ acknowledged: true as const }),
    status: async (input: { workerSlot: string }): Promise<WorkerStatus> => {
      // An unreachable host is what a killed Worker process looks like from the plane: the pipe is gone, so
      // every probe rejects. Card CARD-WORKER-LIVENESS-NO-ESCALATION records what the plane does with that.
      if (options?.unreachable) throw new Error("worker host is gone (EPIPE)");
      return {
        ...status,
        assignmentId: assignment.id,
        leaseGeneration: assignment.leaseGeneration,
        ...(input.workerSlot === "worker-1" && parentWorkerState ? { state: parentWorkerState } : {}),
      };
    },
    stop: async (input: { workerSlot: string }) => {
      if (options?.unreachable) throw new Error("worker host is gone (EPIPE)");
      stopped.push(input.workerSlot);
      return { acknowledged: true as const };
    },
    start: async () => {
      starts += 1;
      return { acknowledged: true as const };
    },
    startJob: async () => ({
      pid: 1234,
      startedAt: new Date().toISOString(),
    }),
    stopJob: async (input: { jobId: string }) => {
      stoppedJobs.push(input.jobId);
      return {
        jobId: input.jobId, state: "STOPPED" as const, pid: 1234,
        logPath: path.join(root, "jobs", `${input.jobId}.log`), logSha256: "a".repeat(64),
        exitCode: null, error: "Stopped by Agent cancellation.", startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
      };
    },
    wakeAgent: async (input: { reason: string }) => {
      wakeCalls += 1;
      wakeReasons.push(input.reason);
      return { acknowledged: true as const };
    },
    jobStatus: async (input: { jobId: string }) => ({
      jobId: input.jobId, state: "COMPLETED" as const, pid: 1234,
      logPath: path.join(root, "jobs", `${input.jobId}.log`), logSha256: "a".repeat(64),
      exitCode: 0, error: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
    }),
  } as unknown as WorkerControl;
  const supervisor = new AgentSupervisor(
    config,
    store,
    worker,
    {
      issueToken: () => ({ token: "test-broker-token", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      revokeAgent: (agentNodeId: string) => { revokedAgents.push(agentNodeId); },
    } as unknown as ModelBroker,
    workspaces,
    4,
  );
  return {
    config, store, supervisor, ticket, assignment, parent, child, childWorkspace, parentWorkspace,
    stopped, stoppedJobs, revokedAgents,
    starts: () => starts, wakeCalls: () => wakeCalls, wakeReasons: () => wakeReasons,
    setParentWorkerState: (state: WorkerStatus["state"] | null) => { parentWorkerState = state; },
  };
}

function createActiveTeamPlan(
  store: Store,
  config: Awaited<ReturnType<typeof fixture>>["config"],
  parent: Awaited<ReturnType<typeof fixture>>["parent"],
  assignment: Awaited<ReturnType<typeof fixture>>["assignment"],
) {
  const task = store.getTask(parent.ticketId);
  const profile = profileSnapshot(config.defaultDelegatedProfile);
  return store.createTeamPlan({
    ticketId: parent.ticketId,
    assignmentId: assignment.id,
    rootAgentId: parent.id,
    mandateId: task.mandate!.mandateId,
    goal: "Complete the coordinator merge test.",
    planDigest: "e".repeat(64),
    maxRepairRounds: 2,
    steps: [{
      key: "implement",
      name: "Implement through a scoped write child",
      goal: "Write only inside src.",
      executor: profile.executorKind,
      profileId: profile.profileId,
      profile,
      mode: "write",
      purpose: "implementation",
      required: true,
      dependsOn: [],
      acceptance: ["The write child has a bound report."],
      maxAttempts: 1,
    }],
  });
}

const completedStatus: WorkerStatus = {
  assignmentId: "",
  leaseGeneration: 0,
  state: "COMPLETED",
  sessionPath: "recovered-session.jsonl",
  sessionCursor: "recovered-cursor",
  pendingActions: [],
  inputStates: [],
  assistantText: "Recovered completed subagent report.",
  error: null,
};

describe("AgentNode restart reconciliation", () => {
  it("surfaces a child Worker PendingAction with its Agent and worker-slot binding", async () => {
    const actionId = randomUUID();
    const inputDigest = "d".repeat(64);
    const { store, supervisor, ticket, child } = await fixture({
      ...completedStatus,
      state: "WAITING_USER",
      assistantText: null,
      pendingActions: [{
        id: actionId,
        toolName: "powershell",
        reason: "Exact verification command requires approval.",
        summary: "node --test",
        inputDigest,
      }],
    });
    try {
      await supervisor.refreshAgent(child.id);

      const action = store.getPendingAction(actionId);
      assert.equal(action.ticketId, ticket.id);
      assert.equal(action.agentNodeId, child.id);
      assert.equal(action.workerSlot, child.workerSlot);
      assert.equal(action.assignmentId, child.parentAssignmentId);
      assert.equal(action.inputDigest, inputDigest);
      assert.equal(store.getTask(ticket.id).state, "WAITING_USER");
      assert.equal(store.getAssignment(child.parentAssignmentId).state, "WAITING_USER");

      await supervisor.refreshAgent(child.id);
      assert.equal(store.listPendingActions(ticket.id).length, 1);
    } finally {
      store.close();
    }
  });

  it("recovers a completed write report and merges it without starting the model again", async () => {
    const { store, supervisor, child, childWorkspace, parentWorkspace, stopped, starts } = await fixture(completedStatus);
    try {
      writeFileSync(path.join(childWorkspace.workspacePath, "src", "a.txt"), "recovered-change\n");
      store.interruptActive();
      assert.equal(store.getAgentNode(child.id).state, "INTERRUPTED");

      const recovered = await supervisor.reconcileInterrupted(child.id);

      assert.equal(recovered.state, "COMPLETED", recovered.error ?? "recovered AgentNode failed without an error");
      assert.equal(recovered.report?.sessionPath, "recovered-session.jsonl");
      assert.ok(recovered.report?.merge);
      assert.notEqual(recovered.report.merge.parentBeforeDigest, recovered.report.merge.parentAfterDigest);
      assert.equal(readFileSync(path.join(parentWorkspace.workspacePath, "src", "a.txt"), "utf8"), "recovered-change\n");
      assert.deepEqual(stopped, ["worker-2"]);
      assert.equal(starts(), 0);
    } finally {
      store.close();
    }
  });

  it("stops an interrupted live session and fails it closed without replay", async () => {
    const { store, supervisor, child, stopped, starts } = await fixture({
      ...completedStatus,
      state: "RUNNING",
      assistantText: null,
    });
    try {
      store.interruptActive();
      const reconciled = await supervisor.reconcileInterrupted(child.id);
      assert.equal(reconciled.state, "FAILED");
      assert.deepEqual(stopped, ["worker-2"]);
      assert.equal(starts(), 0);
      assert.equal(store.listAvailableAgentWorkerSlots(4).includes("worker-2"), true);
    } finally {
      store.close();
    }
  });

  it("defers parent completion until descendants settle, then wakes the parent RPC", async () => {
    const { store, supervisor, parent, child, wakeCalls, wakeReasons } = await fixture(completedStatus);
    try {
      const deferred = await supervisor.refreshAgent(parent.id);
      assert.equal(deferred.state, "WAITING_CHILD");
      assert.equal(deferred.report, null);
      assert.equal(wakeCalls(), 0);
      await supervisor.refreshAgent(parent.id);
      assert.equal(
        store.listEvents(parent.ticketId).filter((event) => event.type === "agent_completion_deferred").length,
        1,
      );

      const completedChild = await supervisor.refreshAgent(child.id);
      assert.equal(completedChild.state, "COMPLETED");
      assert.equal(store.getAgentNode(parent.id).state, "RUNNING");
      assert.equal(wakeCalls(), 1);
      assert.match(wakeReasons()[0] ?? "", /untrusted task evidence/);
      assert.match(wakeReasons()[0] ?? "", new RegExp(child.id));
      assert.match(wakeReasons()[0] ?? "", /Recovered completed subagent report/);
      const ready = store.listEvents(parent.ticketId).find((event) => event.type === "agent_tree_ready");
      assert.ok(Number(ready?.data?.settlementBytes) > 100);
      assert.match(String(ready?.data?.settlementSha256), /^[a-f0-9]{64}$/);
      assert.match(wakeReasons()[0] ?? "", /without calling tools/);
      assert.match(wakeReasons()[0] ?? "", /Do not execute or request a command or Job/);
    } finally {
      store.close();
    }
  });

  it("binds a delegation wait event to the parent and records the child separately", async () => {
    const { store, supervisor, parent, child } = await fixture(completedStatus);
    try {
      store.updateAgentNode(child.id, { state: "CANCELLED" });
      const delegated = await supervisor.delegate({
        parentAgentId: parent.id,
        goal: "Inspect the delegation event binding.",
        mode: "read_only",
      });

      const waiting = store.listEvents(parent.ticketId)
        .find((event) =>
          event.type === "agent_parent_waiting_child" &&
          event.data?.reason === "delegation" &&
          event.data?.childAgentNodeId === delegated.id);
      assert.deepEqual(waiting?.data, {
        reason: "delegation",
        childAgentNodeId: delegated.id,
        agentNodeId: parent.id,
      });
    } finally {
      store.close();
    }
  });

  it("wakes a parent when its background Job completes", async () => {
    const { store, supervisor, parent, child, wakeCalls } = await fixture(completedStatus);
    try {
      store.updateAgentNode(child.id, { state: "CANCELLED" });
      store.updateAgentNode(parent.id, { state: "WAITING_CHILD" });
      const job = store.createBackgroundJob({
        ticketId: parent.ticketId, agentNodeId: parent.id, assignmentId: parent.parentAssignmentId,
        workerSlot: parent.workerSlot, commandId: "check", commandDigest: "b".repeat(64),
        logPath: path.join(tmpdir(), `${randomUUID()}.log`), timeoutAt: new Date(Date.now() + 60_000).toISOString(),
      });
      store.startBackgroundJob(job.id, 1234);

      const finished = await supervisor.refreshJob(job.id);
      assert.equal(finished.state, "COMPLETED");
      assert.equal(store.getAgentNode(parent.id).state, "RUNNING");
      assert.equal(wakeCalls(), 1);
    } finally {
      store.close();
    }
  });

  it("records why a parent entered WAITING_CHILD before a background Job settles", async () => {
    const { store, supervisor, parent } = await fixture(completedStatus);
    try {
      const job = await supervisor.startJob({
        agentNodeId: parent.id,
        commandId: "check",
        timeoutMs: 10_000,
      });

      assert.equal(store.getAgentNode(parent.id).state, "WAITING_CHILD");
      const waiting = store.listEvents(parent.ticketId)
        .find((event) => event.type === "agent_parent_waiting_child");
      assert.deepEqual(waiting?.data, {
        agentNodeId: parent.id,
        reason: "background_job",
        jobId: job.id,
      });
    } finally {
      store.close();
    }
  });

  it("defers parent wake during a PendingAction and retries after the Worker resumes", async () => {
    const { store, supervisor, parent, child, wakeCalls, setParentWorkerState } = await fixture(completedStatus);
    try {
      store.updateAgentNode(parent.id, { state: "WAITING_CHILD" });
      setParentWorkerState("WAITING_USER");

      const completedChild = await supervisor.refreshAgent(child.id);
      assert.equal(completedChild.state, "COMPLETED");
      assert.equal(store.getAgentNode(parent.id).state, "WAITING_CHILD");
      assert.equal(wakeCalls(), 0);

      setParentWorkerState("RUNNING");
      const resumedParent = await supervisor.refreshAgent(parent.id);
      assert.equal(resumedParent.state, "RUNNING");
      assert.equal(wakeCalls(), 1);
    } finally {
      store.close();
    }
  });

  it("keeps a coordinator waiting until its TeamPlan settles, then accepts only a completed write-child merge", async () => {
    const {
      config, store, supervisor, assignment, parent, child, childWorkspace, parentWorkspace,
    } = await fixture(completedStatus, { coordinator: true });
    try {
      const plan = createActiveTeamPlan(store, config, parent, assignment);
      writeFileSync(path.join(childWorkspace.workspacePath, "src", "a.txt"), "team-child-change\n");

      const completedChild = await supervisor.refreshAgent(child.id);
      assert.equal(completedChild.state, "COMPLETED");
      assert.ok(completedChild.report?.merge);
      assert.equal((await supervisor.refreshAgent(parent.id)).state, "WAITING_CHILD");
      const waitingRoot = store.getAgentNode(parent.id);
      assert.equal(waitingRoot.state, "WAITING_CHILD");
      assert.equal(waitingRoot.report, null);
      assert.equal(waitingRoot.workspaceDigest, completedChild.report.merge.parentAfterDigest);
      assert.equal(store.getTeamPlan(plan.id).state, "ACTIVE");

      store.setTeamPlanState(plan.id, "SUCCEEDED", "Fixture TeamPlan settled before coordinator completion.");
      const completedRoot = await supervisor.refreshAgent(parent.id);

      assert.equal(completedRoot.state, "COMPLETED", completedRoot.error ?? "coordinator failed unexpectedly");
      assert.deepEqual(completedRoot.report?.changedFiles, ["src/a.txt"]);
      assert.equal(completedRoot.workspaceDigest, completedChild.report.merge.parentAfterDigest);
      assert.equal(readFileSync(path.join(parentWorkspace.workspacePath, "src", "a.txt"), "utf8"), "team-child-change\n");
      assert.equal(
        store.listEvents(parent.ticketId).some((event) =>
          event.type === "agent_node_failed" && event.data?.reason === "AGENT_WORKSPACE_PATH_BINDING"),
        false,
      );
    } finally {
      store.close();
    }
  });

  it("fails a coordinator closed when its root workspace changes outside a completed child merge", async () => {
    const { config, store, supervisor, assignment, parent, child, childWorkspace, parentWorkspace } =
      await fixture(completedStatus, { coordinator: true });
    try {
      const plan = createActiveTeamPlan(store, config, parent, assignment);
      writeFileSync(path.join(childWorkspace.workspacePath, "src", "a.txt"), "bound-child-change\n");
      assert.equal((await supervisor.refreshAgent(child.id)).state, "COMPLETED");
      writeFileSync(path.join(parentWorkspace.workspacePath, "src", "a.txt"), "unattributed-change\n");
      store.setTeamPlanState(plan.id, "SUCCEEDED", "Fixture TeamPlan settled before coordinator completion.");

      const failedRoot = await supervisor.refreshAgent(parent.id);

      assert.equal(failedRoot.state, "FAILED");
      assert.match(failedRoot.error ?? "", /Coordinator workspace changed without a bound completed write child merge/);
      assert.equal(failedRoot.report, null);
    } finally {
      store.close();
    }
  });

  it("records trusted Codex usage once before completing the AgentReport", async () => {
    const executorUsage = {
      inputTokens: 12840,
      cachedInputTokens: 12544,
      outputTokens: 53,
      reasoningOutputTokens: 41,
    };
    const { store, supervisor, child } = await fixture(
      { ...completedStatus, executorUsage },
      { childExecutor: "codex" },
    );
    try {
      const completed = await supervisor.refreshAgent(child.id);

      assert.equal(completed.state, "COMPLETED", completed.error ?? "Codex Agent failed unexpectedly");
      assert.deepEqual(completed.report?.usage, {
        input: 296,
        output: 53,
        cacheRead: 12544,
        cacheWrite: 0,
        total: 12893,
      });
      const records = store.listUsage(child.ticketId).filter((record) => record.agentNodeId === child.id);
      assert.equal(records.length, 1);
      assert.equal(records[0]?.requestId, `executor:${child.id}`);
      assert.equal(records[0]?.simulated, false);
      assert.deepEqual(
        {
          input: records[0]?.input,
          output: records[0]?.output,
          cacheRead: records[0]?.cacheRead,
          cacheWrite: records[0]?.cacheWrite,
          total: records[0]?.total,
        },
        completed.report?.usage,
      );

      await supervisor.refreshAgent(child.id);
      assert.equal(
        store.listUsage(child.ticketId).filter((record) => record.agentNodeId === child.id).length,
        1,
      );
    } finally {
      store.close();
    }
  });

  it("fails a completed Codex Agent closed when trusted usage is missing", async () => {
    const { store, supervisor, child, stopped } = await fixture(
      completedStatus,
      { childExecutor: "codex" },
    );
    try {
      const failed = await supervisor.refreshAgent(child.id);

      assert.equal(failed.state, "FAILED");
      assert.match(failed.error ?? "", /CODEX_USAGE_MISSING/);
      assert.equal(failed.report, null);
      assert.equal(store.listUsage(child.ticketId).filter((record) => record.agentNodeId === child.id).length, 0);
      assert.ok(stopped.includes("worker-2"));
    } finally {
      store.close();
    }
  });

  it("cancels the full Agent tree, fences leases, and stops Jobs before Workers", async () => {
    const { store, supervisor, parent, child, stopped, stoppedJobs, revokedAgents } = await fixture(completedStatus);
    try {
      const job = store.createBackgroundJob({
        ticketId: child.ticketId,
        agentNodeId: child.id,
        assignmentId: child.parentAssignmentId,
        workerSlot: child.workerSlot,
        commandId: "check",
        commandDigest: "b".repeat(64),
        logPath: path.join(tmpdir(), `${randomUUID()}.log`),
        timeoutAt: new Date(Date.now() + 60_000).toISOString(),
      });
      store.startBackgroundJob(job.id, 1234);

      const result = await supervisor.cancel(parent.id, "Administrator cancelled the Agent tree.");

      assert.deepEqual(new Set(result.agentNodeIds), new Set([parent.id, child.id]));
      assert.equal(store.getAgentNode(parent.id).state, "CANCELLED");
      assert.equal(store.getAgentNode(child.id).state, "CANCELLED");
      assert.equal(store.getBackgroundJob(job.id).state, "STOPPED");
      assert.deepEqual(stoppedJobs, [job.id]);
      assert.deepEqual(new Set(stopped), new Set([parent.workerSlot, child.workerSlot]));
      assert.deepEqual(new Set(revokedAgents), new Set([parent.id, child.id]));
      assert.equal(store.listActiveAgentNodes(parent.ticketId).length, 0);
      assert.equal(store.listActiveBackgroundJobs(parent.ticketId).length, 0);
    } finally {
      store.close();
    }
  });

  it("records the probe failure but keeps the tree live when the Worker host is unreachable", async () => {
    // Characterisation test, not an endorsement. A single failed probe produces an event and no verdict:
    // refreshAgent rejects, tick catches it, and the tree stays RUNNING. That is the half of
    // CARD-WORKER-LIVENESS-NO-ESCALATION this test pins. Measured in run rt-s24-q16a, the other half is that
    // nothing ever turns that pause into a decision either: the root went INTERRUPTED through the wake path
    // (agent-supervisor.ts:816) while the Ticket stayed RUNNING and scheduler_error accumulated without end.
    // When that card closes with a real escalation, this test has to change on purpose rather than by accident.
    const { store, supervisor, parent, ticket } = await fixture(completedStatus, { unreachable: true });
    try {
      await assert.rejects(() => supervisor.refreshAgent(parent.id), /worker host is gone/);
      assert.equal(store.getAgentNode(parent.id).state, "RUNNING", "an unreachable Worker must not be read as a verdict");

      await supervisor.tick();

      const events = store.listEvents(ticket.id).map((event) => event.type);
      assert.ok(events.includes("agent_refresh_failed"), `expected agent_refresh_failed in ${events.join(",")}`);
      assert.equal(store.getAgentNode(parent.id).state, "RUNNING");
      assert.equal(store.getTask(ticket.id).state, "RUNNING");
    } finally {
      store.close();
    }
  });
});
