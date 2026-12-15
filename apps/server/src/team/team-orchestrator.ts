import { z } from "zod";
import {
  canonicalJson,
  sha256,
  type AgentNode,
  type TeamCompletionState,
  type TeamPlan,
  type TeamPlanSubmission,
  type TeamStep,
} from "@superagent/contracts";
import type { SuperAgentConfig } from "../config.js";
import type { Store } from "../store/store.js";
import {
  assertProfileEnabled,
  getExecutorProfile,
  profileSnapshot,
} from "../models/profile-registry.js";

const submissionSchema = z.object({
  goal: z.string().trim().min(1).max(4000),
  steps: z.array(z.object({
    key: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    name: z.string().trim().min(1).max(160),
    goal: z.string().trim().min(1).max(4000),
    executor: z.enum(["pi", "codex", "claude", "opencode"]),
    profileId: z.string().min(1).max(64),
    mode: z.enum(["read_only", "write"]),
    purpose: z.enum(["implementation", "review", "verification", "analysis"]),
    required: z.boolean().default(true),
    dependsOn: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)).max(10).default([]),
    acceptance: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
    maxAttempts: z.number().int().min(1).max(3).default(1),
  }).strict()).min(1).max(7),
}).strict();
type ParsedTeamPlanSubmission = z.infer<typeof submissionSchema>;

export interface TeamAgentRuntime {
  delegate(input: {
    parentAgentId: string;
    goal: string;
    mode: AgentNode["mode"];
    executor?: AgentNode["executor"];
    profileId?: string;
    teamPlanId?: string;
    teamStepId?: string;
  }): Promise<AgentNode>;
  cancel(parentAgentId: string, reason: string): Promise<{ agentNodeIds: string[] }>;
}

export class TeamOrchestrator {
  constructor(
    private readonly config: SuperAgentConfig,
    private readonly store: Store,
    private readonly agents: TeamAgentRuntime,
  ) {}

  async submitPlan(callerAgentId: string, input: TeamPlanSubmission): Promise<TeamPlan> {
    if (!this.store.getFeatureFlags().teamOrchestrator) {
      throw new Error("Team orchestrator is disabled by the current Feature Flag.");
    }
    const caller = this.store.getAgentNode(callerAgentId);
    if (caller.role !== "coordinator" || caller.depth !== 0 || caller.parentAgentId !== null ||
        !caller.selfCapabilities.includes("team:plan")) {
      throw new Error("TEAM_PLAN_COORDINATOR_REQUIRED");
    }
    const task = this.store.getTask(caller.ticketId);
    if (task.state !== "RUNNING" || task.activeAssignmentId !== caller.parentAssignmentId || !task.mandate) {
      throw new Error("TEAM_PLAN_TASK_NOT_ACTIVE");
    }
    const parsed = submissionSchema.parse(input);
    this.validateGraph(parsed);
    const prepared = parsed.steps.map((step) => {
      const definition = getExecutorProfile(this.config.executorProfiles, step.profileId);
      if (definition.executorKind !== step.executor) throw new Error(`TEAM_PROFILE_EXECUTOR_MISMATCH: ${step.key}`);
      if (definition.status !== "VERIFIED") throw new Error(`TEAM_PROFILE_NOT_VERIFIED: ${step.profileId}`);
      assertProfileEnabled(definition, this.store.getFeatureFlags());
      return { ...step, profile: profileSnapshot(definition) };
    });
    const planDigest = sha256(canonicalJson({
      ticketId: task.id,
      assignmentId: caller.parentAssignmentId,
      rootAgentId: caller.id,
      rootCapabilityHash: caller.capabilityHash,
      mandateId: task.mandate.mandateId,
      goal: parsed.goal,
      steps: prepared,
    }));
    const existing = this.store.getLatestTeamPlan(caller.parentAssignmentId);
    if (existing) {
      if (existing.planDigest === planDigest) return existing;
      throw new Error("TEAM_PLAN_ALREADY_SUBMITTED");
    }
    return this.store.createTeamPlan({
      ticketId: task.id,
      assignmentId: caller.parentAssignmentId,
      rootAgentId: caller.id,
      mandateId: task.mandate.mandateId,
      goal: parsed.goal,
      planDigest,
      maxRepairRounds: Math.min(2, task.mandate.contract.budget.repairRounds),
      steps: prepared.map((step) => ({
        key: step.key,
        name: step.name,
        goal: step.goal,
        executor: step.executor,
        profileId: step.profileId,
        profile: step.profile,
        mode: step.mode,
        purpose: step.purpose,
        required: step.required,
        dependsOn: [...step.dependsOn],
        acceptance: [...step.acceptance],
        maxAttempts: step.maxAttempts,
      })),
    });
  }

  async statusFor(callerAgentId: string, planId?: string): Promise<TeamPlan | null> {
    const caller = this.store.getAgentNode(callerAgentId);
    if (caller.role !== "coordinator" || !caller.selfCapabilities.includes("team:status")) {
      throw new Error("TEAM_STATUS_COORDINATOR_REQUIRED");
    }
    if (planId) {
      const plan = this.store.getTeamPlan(planId);
      if (plan.rootAgentId !== caller.id) throw new Error("TEAM_PLAN_OUTSIDE_COORDINATOR");
      return plan;
    }
    return this.store.getLatestTeamPlan(caller.parentAssignmentId);
  }

  async requestRevision(input: {
    callerAgentId: string;
    planId: string;
    targetStepKey: string;
    sourceStepKey: string;
    reason: string;
  }): Promise<TeamPlan> {
    const plan = await this.statusFor(input.callerAgentId, input.planId);
    if (!plan || (plan.state !== "ACTIVE" && plan.state !== "READY_FOR_FINALIZATION")) {
      throw new Error("TEAM_PLAN_NOT_REVISABLE");
    }
    const source = plan.steps.find((step) => step.key === input.sourceStepKey);
    const directFailedRetry = source?.key === input.targetStepKey && source.state === "FAILED";
    if (!source || (!directFailedRetry && source.state !== "SUCCEEDED")) {
      throw new Error("TEAM_REVISION_SOURCE_NOT_EVIDENCED");
    }
    if (!directFailedRetry && !this.isUpstreamOf(plan, input.targetStepKey, source.key)) {
      throw new Error("TEAM_REVISION_TARGET_NOT_UPSTREAM");
    }
    const active = this.store.listActiveAgentNodes(plan.ticketId)
      .filter((agent) => agent.id !== plan.rootAgentId);
    if (active.length > 0) throw new Error("TEAM_REVISION_WAITS_FOR_ACTIVE_AGENTS");
    const reason = input.reason.trim();
    if (!reason) throw new Error("TEAM_REVISION_REASON_REQUIRED");
    this.store.appendEvent(plan.ticketId, {
      type: "team_revision_requested_by_coordinator",
      level: "warn",
      message: reason.slice(0, 2000),
      data: {
        planId: plan.id,
        targetStepKey: input.targetStepKey,
        sourceStepKey: input.sourceStepKey,
        sourceResultDigest: source.resultDigest,
      },
    });
    return this.store.resetTeamStepsForRevision(plan.id, input.targetStepKey);
  }

  async requestFinalization(callerAgentId: string, planId: string): Promise<TeamPlan> {
    const plan = await this.statusFor(callerAgentId, planId);
    if (!plan || plan.state !== "READY_FOR_FINALIZATION") throw new Error("TEAM_PLAN_NOT_READY_FOR_FINALIZATION");
    const required = plan.steps.filter((step) => step.required);
    if (required.length === 0 || !required.every((step) => step.state === "SUCCEEDED")) {
      throw new Error("TEAM_PLAN_REQUIRED_STEPS_INCOMPLETE");
    }
    const active = this.store.listActiveAgentNodes(plan.ticketId)
      .filter((agent) => agent.id !== plan.rootAgentId);
    if (active.length > 0) throw new Error("TEAM_PLAN_WAITS_FOR_ACTIVE_AGENTS");
    return this.store.setTeamPlanState(
      plan.id,
      "SUCCEEDED",
      "Pi Lead requested finalization after all required TeamSteps were evidenced. Delivery checks remain mandatory.",
    );
  }

  completionStateFor(ticketId: string): TeamCompletionState {
    return this.store.getTeamCompletionState(ticketId);
  }

  async tick(): Promise<void> {
    for (const plan of this.store.listActiveTeamPlans()) {
      try {
        await this.advancePlan(plan.id);
      } catch (error) {
        this.store.appendEvent(plan.ticketId, {
          type: "team_orchestrator_error",
          level: "error",
          message: error instanceof Error ? error.message : String(error),
          data: { planId: plan.id },
        });
      }
    }
  }

  private async advancePlan(planId: string): Promise<void> {
    let plan = this.store.getTeamPlan(planId);
    for (const step of plan.steps.filter((candidate) => candidate.state === "RUNNING")) {
      await this.reconcileRunningStep(plan, step);
    }
    plan = this.store.refreshTeamStepReadiness(plan.id);
    if (plan.state !== "ACTIVE") return;

    let writeRunning = plan.steps.some((step) => step.state === "RUNNING" && step.mode === "write");
    for (const step of plan.steps.filter((candidate) => candidate.state === "READY")) {
      if (step.mode === "write" && writeRunning) continue;
      const root = this.store.getAgentNode(plan.rootAgentId);
      if (!["STARTING", "RUNNING", "WAITING_CHILD"].includes(root.state)) break;
      try {
        const definition = getExecutorProfile(this.config.executorProfiles, step.profileId);
        if (definition.status !== "VERIFIED") throw new Error(`TEAM_PROFILE_NOT_VERIFIED: ${step.profileId}`);
        assertProfileEnabled(definition, this.store.getFeatureFlags());
      } catch (error) {
        this.store.failTeamStep({
          stepId: step.id,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      let claimed: TeamStep;
      try {
        claimed = this.store.claimTeamStep(step.id, root.workspaceDigest);
        if (claimed.mode === "write") writeRunning = true;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("TEAM_STEP_NOT_READY")) continue;
        throw error;
      }
      let child: AgentNode | null = null;
      try {
        child = await this.agents.delegate({
          parentAgentId: plan.rootAgentId,
          goal: this.stepPrompt(plan, claimed),
          mode: claimed.mode,
          executor: claimed.executor,
          profileId: claimed.profileId,
          teamPlanId: plan.id,
          teamStepId: claimed.id,
        });
        this.store.bindTeamStepExecutorRun({
          stepId: claimed.id,
          agentNodeId: child.id,
          inputCandidateDigest: claimed.candidateDigest,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (child) {
          try { await this.agents.cancel(child.id, "TeamStep binding failed before execution could be accepted."); }
          catch { /* Persisted terminal state remains authoritative. */ }
        }
        if (this.isCapacityError(message)) {
          this.store.releaseTeamStepClaim(claimed.id, claimed.attempt);
          break;
        }
        this.store.failTeamStep({ stepId: claimed.id, agentNodeId: child?.id ?? null, error: message });
      }
    }

    plan = this.store.refreshTeamStepReadiness(plan.id);
    const required = plan.steps.filter((step) => step.required);
    const active = plan.steps.some((step) => step.state === "RUNNING");
    if (!active && required.every((step) => step.state === "SUCCEEDED")) {
      this.store.setTeamPlanState(
        plan.id,
        "READY_FOR_FINALIZATION",
        "All required TeamSteps have bound reports and candidate digests. Pi Lead must request finalization or revision.",
      );
      return;
    }
    const blocked = !active && required.some((step) => ["FAILED", "CANCELLED", "INTERRUPTED"].includes(step.state));
    if (blocked && plan.repairRound >= plan.maxRepairRounds) {
      this.store.setTeamPlanState(
        plan.id,
        "FAILED",
        "A required TeamStep failed and the bounded repair allowance is exhausted.",
      );
    }
  }

  private async reconcileRunningStep(plan: TeamPlan, step: TeamStep): Promise<void> {
    if (!step.agentNodeId) {
      this.store.failTeamStep({ stepId: step.id, error: "TEAM_STEP_CLAIM_WITHOUT_EXECUTOR" });
      return;
    }
    let child: AgentNode;
    try {
      child = this.store.getAgentNode(step.agentNodeId);
    } catch {
      this.store.failTeamStep({ stepId: step.id, agentNodeId: step.agentNodeId, error: "TEAM_STEP_AGENT_MISSING" });
      return;
    }
    if (["FAILED", "CANCELLED", "INTERRUPTED"].includes(child.state)) {
      this.store.failTeamStep({
        stepId: step.id,
        agentNodeId: child.id,
        error: child.error ?? `TEAM_STEP_AGENT_${child.state}`,
      });
      return;
    }
    if (child.state !== "COMPLETED" || !child.report) return;
    const root = this.store.getAgentNode(plan.rootAgentId);
    const candidateDigest = step.mode === "write" ? root.workspaceDigest : child.report.workspaceDigest;
    if (!candidateDigest) {
      this.store.failTeamStep({ stepId: step.id, agentNodeId: child.id, error: "TEAM_STEP_CANDIDATE_MISSING" });
      return;
    }
    if (step.mode === "read_only" && step.candidateDigest !== candidateDigest) {
      this.store.failTeamStep({
        stepId: step.id,
        agentNodeId: child.id,
        error: `TEAM_STEP_READ_ONLY_CANDIDATE_CHANGED:${step.candidateDigest ?? "none"}->${candidateDigest}`,
      });
      return;
    }
    const resultDigest = sha256(canonicalJson({
      planId: plan.id,
      stepId: step.id,
      stepKey: step.key,
      agentNodeId: child.id,
      attempt: step.attempt,
      report: child.report,
    }));
    this.store.completeTeamStep({
      stepId: step.id,
      agentNodeId: child.id,
      candidateDigest,
      resultDigest,
    });
  }

  private validateGraph(plan: ParsedTeamPlanSubmission): void {
    const keys = new Set<string>();
    for (const step of plan.steps) {
      if (keys.has(step.key)) throw new Error(`TEAM_PLAN_DUPLICATE_STEP: ${step.key}`);
      keys.add(step.key);
    }
    for (const step of plan.steps) {
      for (const dependency of step.dependsOn) {
        if (!keys.has(dependency)) throw new Error(`TEAM_PLAN_UNKNOWN_DEPENDENCY: ${step.key}->${dependency}`);
      }
    }
    const byKey = new Map(plan.steps.map((step) => [step.key, step]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (key: string): void => {
      if (visiting.has(key)) throw new Error(`TEAM_PLAN_CYCLE: ${key}`);
      if (visited.has(key)) return;
      visiting.add(key);
      for (const dependency of byKey.get(key)?.dependsOn ?? []) visit(dependency);
      visiting.delete(key);
      visited.add(key);
    };
    for (const step of plan.steps) visit(step.key);
  }

  private isUpstreamOf(plan: TeamPlan, candidate: string, source: string): boolean {
    const byKey = new Map(plan.steps.map((step) => [step.key, step]));
    const seen = new Set<string>();
    const visit = (key: string): boolean => {
      if (seen.has(key)) return false;
      seen.add(key);
      const step = byKey.get(key);
      if (!step) return false;
      for (const dependency of step.dependsOn) {
        if (dependency === candidate) return true;
        if (visit(dependency)) return true;
      }
      return false;
    };
    return visit(source);
  }

  private stepPrompt(plan: TeamPlan, step: TeamStep): string {
    return JSON.stringify({
      role: step.purpose,
      instruction: step.mode === "write"
        ? "Execute only this approved TeamStep. Modify only files under allowedRoots and return a concise evidence report."
        : "Inspect the frozen candidate only. Do not modify files, run unapproved commands, or claim final delivery.",
      plan: {
        id: plan.id,
        version: plan.version,
        goal: plan.goal,
        candidateDigest: step.candidateDigest,
      },
      step: {
        id: step.id,
        key: step.key,
        name: step.name,
        goal: step.goal,
        acceptance: step.acceptance,
        attempt: step.attempt,
      },
    });
  }

  private isCapacityError(message: string): boolean {
    return message.includes("AGENT_GLOBAL_CAPACITY_EXHAUSTED")
      || message.includes("AGENT_SLOT_BUSY")
      || message.includes("AGENT_FANOUT_LIMIT");
  }
}
