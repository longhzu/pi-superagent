// The assistant orchestrator: turns persisted plans into ordinary Tickets and reconciles their state back into
// the plan without ever calling a model. Every action goes through the existing Ticket pipeline (the Router,
// the human approval card or RouterCoordinator's full-access auto-start, the Scheduler, the Worker), so the
// assistant gains planning and dispatch without a second approval path. Waiting (for an approval, a
// clarification or a dependency) costs no tokens: a tick is database reads only.
import type {
  AssistantPlan, AssistantPlanStep, AssistantStepStatus, TicketSummary, TicketState,
} from "@superagent/contracts";
import { LocalPanelSource } from "../source/local-panel-source.js";
import type { SharedMemoryLike } from "../memory/shared-memory.js";
import type { Store } from "../store/store.js";

export interface AssistantOrchestratorOptions {
  readonly store: Store;
  readonly sharedMemory?: SharedMemoryLike | null;
  /** Wakes the Router after a step Ticket is created, mirroring the assistant's own notifyRouter. */
  readonly notifyRouter?: () => void;
  readonly tickMs?: number;
}

const TERMINAL_STEP_STATUSES: ReadonlySet<AssistantStepStatus> = new Set(["SUCCEEDED", "FAILED", "SKIPPED"]);
const STEP_RANK: Record<AssistantStepStatus, number> = {
  PENDING: 0, READY: 1, AWAITING_APPROVAL: 2, WAITING_CLARIFICATION: 2,
  RUNNING: 3, SUCCEEDED: 4, FAILED: 4, SKIPPED: 4,
};
const RUNNING_TICKET_STATES: ReadonlySet<TicketState> = new Set([
  "QUEUED", "PREPARING", "RUNNING", "WAITING_USER", "WAITING_INPUT", "WAITING_TRIGGER",
  "VERIFYING", "WAITING_REVIEW", "REVIEWING", "PAUSED", "INTERRUPTED",
]);
const FAILED_TICKET_STATES: ReadonlySet<TicketState> = new Set([
  "FAILED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED", "PARTIAL",
]);

/** Ticket state → step status, or null when the state says nothing new about the step. */
export function stepStatusForTicketState(state: TicketState): AssistantStepStatus | null {
  if (state === "DRAFT" || state === "AWAITING_CONFIRMATION") return "AWAITING_APPROVAL";
  if (state === "NEEDS_CLARIFICATION") return "WAITING_CLARIFICATION";
  if (RUNNING_TICKET_STATES.has(state)) return "RUNNING";
  if (state === "DELIVERED") return "SUCCEEDED";
  if (FAILED_TICKET_STATES.has(state)) return "FAILED";
  return null;
}

export class AssistantOrchestrator {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly store: Store;
  private readonly source: LocalPanelSource;
  private readonly sharedMemory: SharedMemoryLike | null;
  private readonly notifyRouter: (() => void) | undefined;
  private readonly tickMs: number;

  constructor(options: AssistantOrchestratorOptions) {
    this.store = options.store;
    this.source = new LocalPanelSource(options.store);
    this.sharedMemory = options.sharedMemory ?? null;
    this.notifyRouter = options.notifyRouter;
    this.tickMs = options.tickMs ?? 1000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.tickMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  notify(): void { void this.tick(); }

  /** One pass over every ACTIVE plan. Does nothing unless both assistant flags are on. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const flags = this.store.getFeatureFlags();
      if (!flags.assistant || !flags.assistantOrchestrator) return;
      for (const plan of this.store.listActiveAssistantPlans()) await this.advance(plan);
    } finally {
      this.ticking = false;
    }
  }

  private taskOrNull(ticketId: string): TicketSummary | null {
    try { return this.store.getTask(ticketId); } catch { return null; }
  }

  private async advance(plan: AssistantPlan): Promise<void> {
    // 1. Reconcile steps that already have a Ticket. The mapping is monotonic: a step never moves backwards.
    for (const step of this.store.listAssistantPlanSteps(plan.id)) {
      if (!step.ticketId || TERMINAL_STEP_STATUSES.has(step.status)) continue;
      const task = this.taskOrNull(step.ticketId);
      if (!task) continue;
      const mapped = stepStatusForTicketState(task.state);
      if (mapped === null || mapped === step.status) continue;
      if (STEP_RANK[mapped] < STEP_RANK[step.status]) continue;
      this.store.updateAssistantPlanStep(step.id, { status: mapped });
      this.store.appendAssistantPlanEvent({
        planId: plan.id, stepId: step.id, ticketId: step.ticketId, type: "step_status_changed",
        actor: "AssistantOrchestrator",
        detail: `Step ${step.stepKey} moved to ${mapped} (ticket ${task.state}).`,
        data: { stepKey: step.stepKey, from: step.status, to: mapped, ticketState: task.state },
      });
    }

    // 2. Advance undispatched steps whose dependencies succeeded, and skip those behind a failed dependency.
    const steps = this.store.listAssistantPlanSteps(plan.id);
    const byKey = new Map(steps.map((step) => [step.stepKey, step] as const));
    let dispatched = false;
    for (const step of steps) {
      if (step.ticketId || TERMINAL_STEP_STATUSES.has(step.status)) continue;
      const dependencies = step.dependsOn
        .map((key) => byKey.get(key))
        .filter((dependency): dependency is AssistantPlanStep => dependency !== undefined);
      if (dependencies.some((dependency) => dependency.status === "FAILED" || dependency.status === "SKIPPED")) {
        this.store.updateAssistantPlanStep(step.id, { status: "SKIPPED" });
        this.store.appendAssistantPlanEvent({
          planId: plan.id, stepId: step.id, type: "step_skipped", actor: "AssistantOrchestrator",
          detail: `Step ${step.stepKey} skipped because a dependency did not succeed.`,
          data: { stepKey: step.stepKey },
        });
        continue;
      }
      if (!dependencies.every((dependency) => dependency.status === "SUCCEEDED")) continue;
      if (step.status === "PENDING") {
        this.store.updateAssistantPlanStep(step.id, { status: "READY" });
        this.store.appendAssistantPlanEvent({
          planId: plan.id, stepId: step.id, type: "step_ready", actor: "AssistantOrchestrator",
          detail: `Step ${step.stepKey} is ready to dispatch.`,
          data: { stepKey: step.stepKey },
        });
      }
      // A fixed event id makes a crash between submit and the local update harmless: the retry gets the
      // same Ticket back instead of creating a second one.
      try {
        const submitted = this.source.submit({
          projectId: plan.projectId, requestText: step.instruction, actor: plan.actor,
          eventId: `assistant-plan-${plan.id}-${step.stepKey}`,
          metadata: {
            createdBy: "assistant", sessionId: plan.sessionId,
            planId: plan.id, stepId: step.id, stepKey: step.stepKey,
          },
        });
        this.store.updateAssistantPlanStep(step.id, { ticketId: submitted.ticketId, status: "AWAITING_APPROVAL" });
        this.store.appendAssistantPlanEvent({
          planId: plan.id, stepId: step.id, ticketId: submitted.ticketId, type: "step_dispatched",
          actor: "AssistantOrchestrator",
          detail: `Step ${step.stepKey} dispatched as ticket ${submitted.ticketId}.`,
          data: { stepKey: step.stepKey, ticketId: submitted.ticketId, eventId: submitted.event.id },
        });
        dispatched = true;
      } catch (error) {
        // Fused, not retried automatically: a failed dispatch is terminal for that step.
        const message = error instanceof Error ? error.message : String(error);
        this.store.updateAssistantPlanStep(step.id, { status: "FAILED" });
        this.store.appendAssistantPlanEvent({
          planId: plan.id, stepId: step.id, type: "step_dispatch_failed", actor: "AssistantOrchestrator",
          detail: `Step ${step.stepKey} could not be dispatched: ${message}`.slice(0, 500),
          data: { stepKey: step.stepKey, error: message.slice(0, 300) },
        });
      }
    }
    if (dispatched) this.notifyRouter?.();

    // 3. Finish the plan once every step is terminal.
    const finalSteps = this.store.listAssistantPlanSteps(plan.id);
    if (finalSteps.length === 0 || !finalSteps.every((step) => TERMINAL_STEP_STATUSES.has(step.status))) return;
    const succeeded = finalSteps.every((step) => step.status === "SUCCEEDED");
    const status = succeeded ? "COMPLETED" : "FAILED";
    const updated = this.store.setAssistantPlanStatus(plan.id, status);
    this.store.appendAssistantPlanEvent({
      planId: plan.id, type: succeeded ? "plan_completed" : "plan_failed", actor: "AssistantOrchestrator",
      detail: succeeded ? `Plan completed: all ${finalSteps.length} step(s) succeeded.`
        : `Plan failed: ${finalSteps.filter((step) => step.status !== "SUCCEEDED").length} step(s) did not succeed.`,
      data: {
        status,
        steps: finalSteps.map((step) => ({ stepKey: step.stepKey, status: step.status, ticketId: step.ticketId })),
      },
    });
    await this.retainConclusion(updated, finalSteps);
  }

  private async retainConclusion(plan: AssistantPlan, steps: AssistantPlanStep[]): Promise<void> {
    if (!this.sharedMemory) return;
    const summary = `助理计划 ${plan.id}（${plan.title}）结论：${plan.status}。${plan.summary} 步骤：`
      + steps.map((step) => `${step.seq}.${step.title}=${step.status}${step.ticketId ? `(${step.ticketId})` : ""}`).join("; ");
    try {
      const outcome = await this.sharedMemory.retain({
        projectId: plan.projectId, role: "assistant", dataCategory: "task",
        summary: summary.slice(0, 2000), sourceRefId: `plan-conclusion-${plan.id}`,
      });
      this.store.appendAssistantPlanEvent({
        planId: plan.id, type: outcome.available ? "shared_memory_retained" : "shared_memory_retain_skipped",
        actor: "AssistantOrchestrator",
        detail: outcome.available ? "Plan conclusion retained in shared memory." : "Plan conclusion was not retained in shared memory.",
        data: { provider: "hindsight-shared", role: "assistant", available: outcome.available, reason: outcome.reason },
      });
    } catch (error) {
      this.store.appendAssistantPlanEvent({
        planId: plan.id, type: "shared_memory_retain_skipped", actor: "AssistantOrchestrator",
        detail: "Plan conclusion was not retained in shared memory.",
        data: { provider: "hindsight-shared", role: "assistant", reason: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}
