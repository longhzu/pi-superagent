import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  canonicalJson,
  createMandate,
  sha256,
  type AgentNode,
  type SourceEvent,
  type TaskContract,
  type TeamPlanSubmission,
} from "@superagent/contracts";
import { afterEach, describe, it } from "vitest";
import type { SuperAgentConfig } from "../config.js";
import { loadConfig } from "../config.js";
import { getExecutorProfile, profileSnapshot } from "../models/profile-registry.js";
import { Store } from "../store/store.js";
import { TeamOrchestrator, type TeamAgentRuntime } from "./team-orchestrator.js";

const fixtures: Array<{ store: Store; root: string }> = [];
afterEach(() => {
  while (fixtures.length) {
    const fixture = fixtures.pop()!;
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

async function fixture(): Promise<{
  config: SuperAgentConfig;
  store: Store;
  rootAgentId: string;
  orchestrator: TeamOrchestrator;
}> {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-team-"));
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "projects.yaml"), JSON.stringify({
    schemaVersion: "0.1",
    projects: [{
      id: "demo",
      name: "Demo",
      sourcePath: source,
      policyVersion: "v1",
      allowedRoots: ["src"],
      commands: [{
        id: "check", label: "Check", executable: process.execPath,
        args: ["--version"], timeoutMs: 30000,
      }],
      activeMinutes: 30,
      repairRounds: 5,
      tokenLimit: 200000,
    }],
  }));
  const config = loadConfig({
    rootDir: root,
    env: { PI_SUPERAGENT_HOME: path.join(root, "var") },
  });
  const store = new Store(path.join(config.dataDir, "control.db"));
  fixtures.push({ store, root });
  store.setFeatureFlag("dynamicSubagents", true);
  store.setFeatureFlag("teamOrchestrator", true);
  const event: SourceEvent = {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: "demo",
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Implement a TeamPlan with a bounded review and revision path",
    metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const proposal = {
    goal: event.requestText,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: ["check"],
    acceptance: [{ id: "A1", text: "Team evidence is bound", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Implement", "Review"],
  };
  store.saveProposal(ticket.id, proposal);
  const contract: TaskContract = {
    schemaVersion: "0.1",
    ticketId: ticket.id,
    projectId: "demo",
    goal: proposal.goal,
    audience: proposal.audience,
    includedScope: proposal.includedScope,
    excludedScope: proposal.excludedScope,
    allowedRoots: proposal.allowedRoots,
    commands: config.projects[0]!.commands,
    acceptance: proposal.acceptance,
    baseCommit: "a".repeat(40),
    policyVersion: "v1",
    budget: {
      activeMinutes: 30,
      repairRounds: 5,
      tokenLimit: 200000,
      roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 },
    },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" },
    remoteWrite: false,
    productionAccess: false,
  };
  const mandate = createMandate({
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
  const rootDefinition = config.defaultRootProfile;
  const rootAgent = store.createAgentNode({
    ticketId: ticket.id,
    parentAgentId: null,
    parentAssignmentId: assignment.id,
    workerSlot: "worker-1",
    mode: "read_only",
    role: "coordinator",
    executor: rootDefinition.executorKind,
    profileId: rootDefinition.profileId,
    profile: profileSnapshot(rootDefinition),
    depth: 0,
    leaseGeneration: assignment.leaseGeneration,
    goal: "Coordinate the persisted TeamPlan.",
    allowedRoots: ["src"],
  });
  store.updateAgentNode(rootAgent.id, {
    state: "RUNNING",
    workspacePath: path.join(root, "root-workspace"),
    workspaceDigest: "b".repeat(64),
    baselineHead: contract.baseCommit,
  });
  let runtime: TeamAgentRuntime;
  runtime = {
    async delegate(input) {
      const definition = getExecutorProfile(config.executorProfiles, input.profileId!);
      if (definition.executorKind !== input.executor) throw new Error("fixture profile mismatch");
      const slot = store.listAvailableAgentWorkerSlots(8)[0];
      if (!slot) throw new Error("AGENT_GLOBAL_CAPACITY_EXHAUSTED");
      const parent = store.getAgentNode(input.parentAgentId);
      const child = store.createAgentNode({
        ticketId: parent.ticketId,
        parentAgentId: parent.id,
        parentAssignmentId: parent.parentAssignmentId,
        workerSlot: slot,
        mode: input.mode,
        executor: definition.executorKind,
        profileId: definition.profileId,
        profile: profileSnapshot(definition),
        depth: 1,
        leaseGeneration: parent.leaseGeneration,
        goal: input.goal,
        allowedRoots: parent.allowedRoots,
      });
      store.updateAgentNode(parent.id, { state: "WAITING_CHILD" });
      store.updateAgentNode(child.id, {
        state: "RUNNING",
        workspacePath: path.join(root, "child-workspace", child.id),
        workspaceDigest: parent.workspaceDigest,
        baselineHead: parent.baselineHead,
      });
      return store.getAgentNode(child.id);
    },
    async cancel(parentAgentId) {
      return { agentNodeIds: store.cancelAgentTree(parentAgentId, "fixture cancel") };
    },
  };
  return {
    config,
    store,
    rootAgentId: rootAgent.id,
    orchestrator: new TeamOrchestrator(config, store, runtime),
  };
}

function planSubmission(): TeamPlanSubmission {
  return {
    goal: "Implement through Pi then review the frozen candidate.",
    steps: [
      {
        key: "implement",
        name: "Implement bounded change",
        goal: "Implement the approved change under src.",
        executor: "pi",
        profileId: "pi-legacy-worker",
        mode: "write",
        purpose: "implementation",
        required: true,
        dependsOn: [],
        acceptance: ["Only src changes"],
        maxAttempts: 2,
      },
      {
        key: "review",
        name: "Review frozen candidate",
        goal: "Review the implementation without modifying files.",
        executor: "pi",
        profileId: "pi-legacy-reviewer",
        mode: "read_only",
        purpose: "review",
        required: true,
        dependsOn: ["implement"],
        acceptance: ["Report issues without changing the candidate"],
        maxAttempts: 1,
      },
    ],
  };
}

function completeChild(store: Store, agentNodeId: string, workspaceDigest: string): AgentNode {
  const child = store.getAgentNode(agentNodeId);
  store.updateAgentNode(child.id, {
    workspaceDigest,
    sessionPath: `session-${child.id}.jsonl`,
    sessionCursor: "1",
  });
  return store.completeAgentNode(child.id, {
    schemaVersion: "0.1",
    agentNodeId: child.id,
    parentAgentId: child.parentAgentId,
    ticketId: child.ticketId,
    assignmentId: child.parentAssignmentId,
    executor: child.executor,
    profileId: child.profileId,
    sessionPath: `session-${child.id}.jsonl`,
    sessionCursor: "1",
    baselineHead: child.baselineHead,
    workspaceDigest,
    mode: child.mode,
    goal: child.goal,
    summary: "Bound TeamStep report.",
    evidence: ["unit-fixture"],
    failures: [],
    questions: [],
    recommendations: [],
    changedFiles: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    createdAt: new Date().toISOString(),
  });
}

describe("TeamOrchestrator", () => {
  it("defaults omitted step controls and binds the plan digest to root capabilities", async () => {
    const { config, store, rootAgentId, orchestrator } = await fixture();
    const submission: TeamPlanSubmission = {
      goal: "Run one minimal TeamStep.",
      steps: [{
        key: "implement",
        name: "Implement",
        goal: "Implement the approved change.",
        executor: "pi",
        profileId: "pi-legacy-worker",
        mode: "write",
        purpose: "implementation",
      }],
    };
    const plan = await orchestrator.submitPlan(rootAgentId, submission);
    const root = store.getAgentNode(rootAgentId);
    const task = store.getTask(root.ticketId);
    const expectedDigest = sha256(canonicalJson({
      ticketId: task.id,
      assignmentId: root.parentAssignmentId,
      rootAgentId: root.id,
      rootCapabilityHash: root.capabilityHash,
      mandateId: task.mandate!.mandateId,
      goal: submission.goal,
      steps: submission.steps.map((step) => ({
        ...step,
        required: true,
        dependsOn: [],
        acceptance: [],
        maxAttempts: 1,
        profile: profileSnapshot(getExecutorProfile(config.executorProfiles, step.profileId)),
      })),
    }));
    assert.equal(plan.steps[0]?.required, true);
    assert.deepEqual(plan.steps[0]?.dependsOn, []);
    assert.deepEqual(plan.steps[0]?.acceptance, []);
    assert.equal(plan.steps[0]?.maxAttempts, 1);
    assert.equal(plan.planDigest, expectedDigest);
  });

  it("keeps the coordinator exception narrower than an ordinary read-only parent", async () => {
    const { config, store, rootAgentId } = await fixture();
    const root = store.getAgentNode(rootAgentId);
    const ordinary = store.createAgentNode({
      ticketId: root.ticketId,
      parentAgentId: null,
      parentAssignmentId: root.parentAssignmentId,
      workerSlot: "worker-2",
      mode: "read_only",
      role: "standard",
      executor: config.defaultRootProfile.executorKind,
      profileId: config.defaultRootProfile.profileId,
      profile: profileSnapshot(config.defaultRootProfile),
      depth: 0,
      leaseGeneration: root.leaseGeneration,
      goal: "An ordinary read-only root must not gain the coordinator exception.",
      allowedRoots: ["src"],
    });
    assert.throws(() => store.createAgentNode({
      ticketId: root.ticketId,
      parentAgentId: ordinary.id,
      parentAssignmentId: root.parentAssignmentId,
      workerSlot: "worker-3",
      mode: "write",
      executor: config.defaultDelegatedProfile.executorKind,
      profileId: config.defaultDelegatedProfile.profileId,
      profile: profileSnapshot(config.defaultDelegatedProfile),
      depth: 1,
      leaseGeneration: root.leaseGeneration,
      goal: "This write delegation must be rejected.",
      allowedRoots: ["src"],
    }), /PERMISSION_EXPANSION/);
  });

  it("drives dependency-ordered steps and permits a bounded revision from ready-for-finalization", async () => {
    const { store, rootAgentId, orchestrator } = await fixture();
    let plan = await orchestrator.submitPlan(rootAgentId, planSubmission());
    const retried = await orchestrator.submitPlan(rootAgentId, planSubmission());
    assert.equal(retried.id, plan.id);
    assert.equal(plan.steps[0]?.state, "READY");
    assert.equal(plan.steps[1]?.state, "WAITING_DEPENDENCY");

    await orchestrator.tick();
    plan = store.getTeamPlan(plan.id);
    assert.equal(plan.steps[0]?.state, "RUNNING");
    const implementation = store.getAgentNode(plan.steps[0]!.agentNodeId!);
    const changedDigest = "c".repeat(64);
    const root = store.getAgentNode(rootAgentId);
    store.updateAgentNode(root.id, { workspaceDigest: changedDigest });
    completeChild(store, implementation.id, changedDigest);

    await orchestrator.tick();
    plan = store.getTeamPlan(plan.id);
    assert.equal(plan.steps[0]?.state, "SUCCEEDED");
    assert.equal(plan.steps[1]?.state, "RUNNING");
    const review = store.getAgentNode(plan.steps[1]!.agentNodeId!);
    completeChild(store, review.id, changedDigest);

    await orchestrator.tick();
    plan = store.getTeamPlan(plan.id);
    assert.equal(plan.state, "READY_FOR_FINALIZATION");

    const revised = await orchestrator.requestRevision({
      callerAgentId: rootAgentId,
      planId: plan.id,
      targetStepKey: "implement",
      sourceStepKey: "review",
      reason: "The review report requires a bounded implementation repair.",
    });
    assert.equal(revised.state, "ACTIVE");
    assert.equal(revised.repairRound, 1);
    assert.equal(revised.steps[0]?.state, "READY");
    assert.equal(revised.steps[1]?.state, "WAITING_DEPENDENCY");
  });

  it("requires Pi Lead finalization after every required step is evidenced", async () => {
    const { config, store, rootAgentId, orchestrator } = await fixture();
    assert.ok(config.executorProfiles.byId.has("pi-legacy-worker"));
    let plan = await orchestrator.submitPlan(rootAgentId, {
      goal: "Run one persisted implementation step.",
      steps: [planSubmission().steps[0]!],
    });
    await orchestrator.tick();
    plan = store.getTeamPlan(plan.id);
    const implementation = store.getAgentNode(plan.steps[0]!.agentNodeId!);
    const changedDigest = "d".repeat(64);
    store.updateAgentNode(rootAgentId, { workspaceDigest: changedDigest });
    completeChild(store, implementation.id, changedDigest);
    await orchestrator.tick();

    plan = store.getTeamPlan(plan.id);
    assert.equal(plan.state, "READY_FOR_FINALIZATION");
    assert.equal(orchestrator.completionStateFor(plan.ticketId).ready, false);
    const finalized = await orchestrator.requestFinalization(rootAgentId, plan.id);
    assert.equal(finalized.state, "SUCCEEDED");
    assert.equal(orchestrator.completionStateFor(plan.ticketId).ready, true);
  });
});
