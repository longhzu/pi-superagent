// P0-006: unique WorkItem state after backend normalization, per the architecture section 5
// priority order ACCEPTED -> CANCELLED -> NEEDS_YOU -> BLOCKED -> ACTIVE -> QUEUED.
// Pure: no DB, no re-running checks, no UI inference. Unknown TicketStates fall to the strict
// "needs verification" side (BLOCKED), never silently pass.

import type { TicketState } from "@superagent/contracts";

/** Backend-normalized facts about one work item's current confirmed revision. */
export interface WorkItemFacts {
  /** States of the tickets attached to the current revision (empty when none are attached). */
  ticketStates: TicketState[];
  /** Actions this actor can genuinely act on (clarification answers, approvals). */
  pendingDecisionCount: number;
  /** True when all necessary steps are delivered but the overall acceptance is still missing. */
  awaitingOverallAcceptance: boolean;
  /** True when any necessary delivery evidence was withdrawn (or conflicts) and not yet replaced. */
  evidenceInvalidated: boolean;
  /** True when a valid repair attempt covers the blocking evidence (replaces it). */
  hasValidReplacement: boolean;
  /** Explicit cancellation was recorded for the item/plan. */
  cancelled: boolean;
  /** Tickets still executing after cancellation ("仍有 N 项在执行"). */
  runningAfterCancel: number;
  /** The current revision satisfies all valid-delivery conditions (delivered, evidence valid,
   *  overall acceptance present when required) and no unfinished necessary work remains. */
  acceptanceComplete: boolean;
}

export interface WorkItemStatusResult {
  state: "ACCEPTED" | "CANCELLED" | "NEEDS_YOU" | "BLOCKED" | "ACTIVE" | "QUEUED";
  /** Human-readable phase for the UI; never a percentage of time or tokens. */
  phase: string | null;
  runningCount: number;
  pendingDecisionCount: number;
  blockers: string[];
  /** "步骤已完成，待整体验收" or "已停止后续安排，仍有 N 项在执行"; null otherwise. */
  note: string | null;
}

const RUNNING_STATES: ReadonlySet<TicketState> = new Set([
  "PREPARING", "RUNNING", "VERIFYING", "WAITING_REVIEW", "REVIEWING", "WAITING_INPUT", "WAITING_TRIGGER",
]);
const DECISION_STATES: ReadonlySet<TicketState> = new Set([
  "NEEDS_CLARIFICATION", "AWAITING_CONFIRMATION", "WAITING_USER",
]);
const BLOCKING_STATES: ReadonlySet<TicketState> = new Set([
  "FAILED", "PARTIAL", "PAUSED", "INTERRUPTED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED",
]);
const QUEUED_STATES: ReadonlySet<TicketState> = new Set(["DRAFT", "QUEUED"]);

/** Classify one normalized fact set into the unique state plus visible counts and blockers. */
export function resolveWorkItemStatus(facts: WorkItemFacts): WorkItemStatusResult {
  const unknown = facts.ticketStates.filter((s) => !(
    RUNNING_STATES.has(s) || DECISION_STATES.has(s) || BLOCKING_STATES.has(s) ||
    QUEUED_STATES.has(s) || s === "CANCELLED" || s === "DELIVERED"
  ));
  const runningCount = facts.ticketStates.filter((s) => RUNNING_STATES.has(s)).length;
  const blockers: string[] = [];
  let note: string | null = null;

  // ACCEPTED first: valid delivery conditions met and nothing unfinished remains.
  if (facts.acceptanceComplete && runningCount === 0 && facts.pendingDecisionCount === 0 && !facts.evidenceInvalidated) {
    return { state: "ACCEPTED", phase: "已验收", runningCount, pendingDecisionCount: facts.pendingDecisionCount, blockers, note: null };
  }

  // CANCELLED second: only when nothing is still in flight; otherwise keep the running count visible.
  if (facts.cancelled) {
    if (facts.runningAfterCancel > 0) {
      note = `已停止后续安排，仍有 ${facts.runningAfterCancel} 项在执行`;
      return { state: "CANCELLED", phase: "已取消", runningCount: facts.runningAfterCancel, pendingDecisionCount: facts.pendingDecisionCount, blockers, note };
    }
    return { state: "CANCELLED", phase: "已取消", runningCount: 0, pendingDecisionCount: facts.pendingDecisionCount, blockers, note: null };
  }

  // NEEDS_YOU third: only genuinely actionable items for this actor.
  const decisionStates = facts.ticketStates.filter((s) => DECISION_STATES.has(s));
  if (facts.pendingDecisionCount > 0 || decisionStates.length > 0) {
    const phase = decisionStates.includes("NEEDS_CLARIFICATION") ? "等你回答"
      : decisionStates.includes("AWAITING_CONFIRMATION") ? "等你确认"
      : "等你决定";
    return { state: "NEEDS_YOU", phase, runningCount, pendingDecisionCount: facts.pendingDecisionCount, blockers, note: null };
  }

  // BLOCKED fourth: blocking states without a valid replacement, plus invalid evidence and the
  // overall-acceptance gap. Unknown states are strict blockers, never passes.
  const blockingStates = facts.ticketStates.filter((s) => BLOCKING_STATES.has(s));
  if (blockingStates.length > 0 && !facts.hasValidReplacement) {
    blockers.push(...blockingStates.map((s) => `工单 ${s}`));
  }
  if (facts.evidenceInvalidated && !facts.hasValidReplacement) blockers.push("证据已撤回或冲突");
  if (facts.awaitingOverallAcceptance) blockers.push("待整体验收");
  if (unknown.length > 0) blockers.push(...unknown.map((s) => `待核实状态 ${s}`));
  if (blockers.length > 0) {
    // The phase follows the surviving blockers: an overall-acceptance gap alone reads
    // "待整体验收", anything else reads "受阻".
    const onlyOverallGap = blockers.length === 1 && blockers[0] === "待整体验收";
    const phase = facts.awaitingOverallAcceptance && onlyOverallGap ? "待整体验收" : "受阻";
    return { state: "BLOCKED", phase, runningCount, pendingDecisionCount: facts.pendingDecisionCount, blockers, note: null };
  }

  // ACTIVE fifth: running or waiting conditions described as-is, not as user todos.
  if (runningCount > 0) {
    const phase = facts.ticketStates.find((s) => s === "VERIFYING") ? "正在验证"
      : facts.ticketStates.find((s) => s === "REVIEWING" || s === "WAITING_REVIEW") ? "正在复核"
      : "处理中";
    return { state: "ACTIVE", phase, runningCount, pendingDecisionCount: 0, blockers, note: null };
  }
  const waiting = facts.ticketStates.find((s) => s === "WAITING_INPUT" || s === "WAITING_TRIGGER" || s === "WAITING_USER");
  if (waiting) {
    return { state: "ACTIVE", phase: "等待条件", runningCount, pendingDecisionCount: 0, blockers, note: null };
  }

  // QUEUED last: not yet dispatched.
  if (facts.ticketStates.some((s) => QUEUED_STATES.has(s)) || facts.ticketStates.length === 0) {
    return { state: "QUEUED", phase: "待开始", runningCount, pendingDecisionCount: 0, blockers, note: null };
  }

  // Delivered tickets exist but nothing else matched: strict needs-verification, not a pass.
  return { state: "BLOCKED", phase: "待核实", runningCount, pendingDecisionCount: 0, blockers: ["待核实"], note: null };
}
