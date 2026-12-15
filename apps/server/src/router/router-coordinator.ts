import type { RouterDecision, TaskProposal, Trigger } from "@superagent/contracts";
import { canonicalJson, createMandate, verifyMandate } from "@superagent/contracts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import type { ProjectPolicy } from "@superagent/contracts";
import { compileContract } from "../domain/policy.js";
import { FULL_ACCESS_AUTO_PRINCIPAL, type Store } from "../store/store.js";
import type { ProposalRouter } from "./router.js";

const terminalStates = new Set(["DELIVERED", "FAILED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"]);

// What a single tick actually did. The route used to answer 200 with the session and a queue depth, so a
// coordinator that refused to run at its first gate was indistinguishable from one that found no work: the
// operator saw queued=3 forever and no reason. `blocked` is the refusal, and null means the tick ran.
export type RouterTickStatus = {
  ran: boolean;
  claimed: number;
  processed: number;
  failed: number;
  blocked: "persistentRouter-disabled" | "system-budget-fence" | "tick-already-running" | null;
};

const idleStatus: RouterTickStatus = {
  ran: false, claimed: 0, processed: 0, failed: 0, blocked: null,
};

export class RouterCoordinator {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private started = false;
  private lastStatus: RouterTickStatus = { ...idleStatus };
  constructor(
    private readonly store: Store,
    private readonly router: ProposalRouter,
    private readonly pollMs = 500,
    private readonly checkpointEvery = 20,
    private readonly projects: ProjectPolicy[] = [],
    private readonly gitExecutable = "git",
  ) {}

  start(): void {
    if (this.timer) return;
    if (!this.started) {
      this.store.requeueProcessingTriggers();
      this.started = true;
    }
    this.timer = setInterval(() => { void this.tick(); }, this.pollMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  notify(): void {
    void this.tick();
  }

  getStatus(): RouterTickStatus {
    return this.lastStatus;
  }

  async tick(): Promise<RouterTickStatus> {
    // A second tick arriving while one is in flight is its own refusal, not a successful no-op.
    const status = this.ticking ? { ...idleStatus, blocked: "tick-already-running" as const } : await this.drain();
    this.lastStatus = status;
    return status;
  }

  private async drain(): Promise<RouterTickStatus> {
    this.ticking = true;
    try {
      const flags = this.store.getFeatureFlags();
      if (!flags.persistentRouter) return { ...idleStatus, blocked: "persistentRouter-disabled" };
      const settings = this.store.getSystemBudgetSettings();
      try {
        this.store.assertSystemBudgetFence("router");
      } catch {
        this.store.updateRouterSession("router-main", { state: "PAUSED" });
        return { ...idleStatus, blocked: "system-budget-fence" };
      }
      this.store.updateRouterSession("router-main", { state: "ACTIVE" });
      const batch = this.store.claimRouterBatch(settings.batchSize);
      if (!batch.length) return { ...idleStatus, ran: true };
      let processed = 0;
      let failed = 0;
      for (const trigger of batch) {
        try {
          await this.processTrigger(trigger);
          processed += 1;
        } catch (error) {
          failed += 1;
          this.handleTriggerFailure(trigger, error);
        }
      }
      if (processed) this.checkpoint();
      return { ran: true, claimed: batch.length, processed, failed, blocked: null };
    } finally {
      this.ticking = false;
    }
  }

  private async processTrigger(trigger: Trigger): Promise<void> {
    const task = this.store.getTask(trigger.ticketId);
    const input = this.store.getInputByTrigger(trigger.id);
    if (!input) throw new Error(`Trigger ${trigger.id} has no persisted Input.`);
    if (terminalStates.has(task.state)) {
      this.store.appendRouterMessage({
        role: "assistant",
        content: {
          type: "router_decision",
          triggerId: trigger.id,
          decision: this.decision("IGNORE", trigger, "Ticket is already terminal.").decision,
        },
      });
      this.store.transaction(() => {
        this.store.markInputDisposition(input.id, "DROPPED", `Ticket state ${task.state} is terminal.`);
        this.store.markTrigger(trigger.id, "IGNORED");
      });
      return;
    }

    const stored = this.findStoredDecision(trigger.id);
    if (stored) {
      this.applyStoredDecision(trigger, input.id, stored);
      return;
    }

    // Reroute triggers (clarification answers) carry their own source event; the
    // Ticket's original event would hide metadata.reroute and skip re-proposal.
    const source = this.store.getSourceEventById(trigger.sourceEventId);
    const explicitReroute = source.metadata.reroute === true;
    const isFollowUp = !explicitReroute && (source.metadata.followUp === true || task.proposal !== null || task.state !== "DRAFT");
    if (isFollowUp) {
      const decision = this.decision(
        "DELIVER_INPUT",
        trigger,
        "The Thread is subscribed to an existing Ticket; route the persisted input without creating another Ticket.",
      ).decision;
      this.store.appendRouterMessage({
        role: "assistant",
        content: { type: "router_decision", triggerId: trigger.id, decision },
      });
      this.store.markTrigger(trigger.id, "ROUTED");
      return;
    }

    if (!this.router.propose) throw new Error("Router does not implement durable proposal mode.");
    const proposal = await this.router.propose(trigger.ticketId, { systemCategory: "router" });
    const decision = this.decision(
      proposal.ambiguities.length ? "CLARIFY" : "PROPOSE_TICKET",
      trigger,
      proposal.ambiguities.length
        ? "The request is missing a necessary choice; clarification is required before approval."
        : "A bounded TaskProposal was produced; human approval remains required.",
      proposal,
    ).decision;

    // The model decision is durable before any Ticket or Input state changes.
    this.store.appendRouterMessage({
      role: "assistant",
      content: { type: "router_decision", triggerId: trigger.id, decision, proposal },
    });
    this.applyProposalDecision(trigger, input.id, proposal);
  }

  private applyStoredDecision(trigger: Trigger, inputId: string, stored: { decision: RouterDecision; proposal?: TaskProposal }): void {
    if (stored.decision.action === "DELIVER_INPUT" || stored.decision.action === "IGNORE") {
      if (stored.decision.action === "IGNORE") this.store.markInputDisposition(inputId, "DROPPED", stored.decision.rationale);
      this.store.markTrigger(trigger.id, stored.decision.action === "IGNORE" ? "IGNORED" : "ROUTED");
      return;
    }
    if (stored.proposal) this.applyProposalDecision(trigger, inputId, stored.proposal);
    else this.store.markTrigger(trigger.id, "FAILED", "Stored Router decision has no applicable proposal.");
  }

  private applyProposalDecision(trigger: Trigger, inputId: string, proposal: TaskProposal): void {
    const task = this.store.getTask(trigger.ticketId);
    const source = this.store.getSourceEventById(task.sourceEventId);
    const project = this.projects.find((candidate) => candidate.id === task.projectId);
    const grant = this.store.getFullAccessGrant(task.projectId);
    const eligible = !proposal.ambiguities.length && source.metadata.createdBy === "assistant" && project !== undefined
      && grant.enabled && grant.enabledAt !== null && source.receivedAt >= grant.enabledAt && grant.autoStartCount < 3;
    this.store.transaction(() => {
      this.store.saveProposal(trigger.ticketId, proposal);
      this.store.applyWorkerInputStates(trigger.ticketId, [{ id: inputId, state: "ACTED" }]);
      this.store.markTrigger(trigger.id, "ROUTED");
    });
    if (eligible) void this.tryAutoStart(task.id, proposal);
  }

  private async tryAutoStart(ticketId: string, proposal: TaskProposal): Promise<void> {
    try {
      const task = this.store.getTask(ticketId);
      if (task.state !== "AWAITING_CONFIRMATION") return;
      const project = this.projects.find((candidate) => candidate.id === task.projectId);
      if (!project) return;
      const result = await promisify(execFile)(this.gitExecutable,
        ["--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "credential.helper=", "-C", project.sourcePath, "rev-parse", "HEAD"],
        { env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" }, windowsHide: true, timeout: 30000 });
      const contract = compileContract({ ticketId, project, proposal, baseCommit: result.stdout.trim(), fullAccess: true });
      const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: FULL_ACCESS_AUTO_PRINCIPAL, confirmedAt: new Date().toISOString() });
      if (!verifyMandate(mandate)) throw new Error("Generated full-access Mandate failed verification.");
      this.store.saveContractAndQueue(mandate);
      this.store.appendEvent(ticketId, { type: "contract_canonicalized", message: "Full-access start automatically approved under the active project grant.", data: { contractHash: mandate.contractHash, fullAccessEpoch: this.store.getFullAccessGrant(task.projectId).epoch } });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!this.store.getTask(ticketId).contract) {
        this.store.appendEvent(ticketId, { type: "full_access_auto_start_refused", level: "warn", message: `Automatic start refused: ${reason}` });
        this.store.recordFullAccessRefusal(this.store.getTask(ticketId).projectId, ticketId, reason);
      }
    }
  }

  private decision(
    action: RouterDecision["action"],
    trigger: Trigger,
    rationale: string,
    proposal?: TaskProposal,
  ): { decision: RouterDecision; proposal?: TaskProposal } {
    return {
      decision: {
        action, ticketId: trigger.ticketId, triggerId: trigger.id, rationale, confidence: 1,
        ...(proposal ? { proposal } : {}),
      },
      ...(proposal ? { proposal } : {}),
    };
  }

  private findStoredDecision(triggerId: string): { decision: RouterDecision; proposal?: TaskProposal } | null {
    const message = this.store.listRouterMessages(500)
      .find((candidate) => candidate.content.type === "router_decision" && candidate.content.triggerId === triggerId);
    if (!message) return null;
    const decision = message.content.decision as RouterDecision | undefined;
    if (!decision || decision.triggerId !== triggerId) return null;
    const proposal = message.content.proposal as TaskProposal | undefined;
    return { decision, ...(proposal ? { proposal } : {}) };
  }

  private handleTriggerFailure(trigger: Trigger, error: unknown): void {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    const latest = this.store.listTriggers({ ticketId: trigger.ticketId, limit: 200 }).find((item) => item.id === trigger.id) ?? trigger;
    this.store.markTrigger(trigger.id, latest.attempts >= 3 ? "FAILED" : "QUEUED", reason);
    try {
      this.store.appendEvent(trigger.ticketId, {
        type: "router_failed", level: "error", message: reason,
        data: { triggerId: trigger.id, attempts: latest.attempts, retry: latest.attempts < 3 },
      });
    } catch { /* The Ticket may not exist in a corrupt migration fixture. */ }
  }

  private checkpoint(): void {
    const session = this.store.getRouterSession();
    if (session.cursor === 0) return;
    const messages = this.store.listRouterMessages(50);
    const summary = messages.map((message) => {
      const decision = message.content.decision as RouterDecision | undefined;
      return decision
        ? `${message.sequence}:${decision.action}:${decision.ticketId}:${decision.rationale}`
        : `${message.sequence}:${message.role}`;
    }).join("\n").slice(-12000);
    const summaryVersion = session.summaryVersion + 1;
    this.store.saveRouterCheckpoint({
      summary,
      summaryVersion,
      state: {
        checkpointEvery: this.checkpointEvery,
        processedCursor: session.cursor,
        at: new Date().toISOString(),
      },
    });
  }
}
