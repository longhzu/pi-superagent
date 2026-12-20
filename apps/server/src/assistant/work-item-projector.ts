// P0-031/032: project one work item's current revision into its unique state, blockers,
// counts, progress, current/next action and safe evidence references. All facts come from one
// batched read (no N+1 per Ticket); waiting conditions are never auto-counted as user todos;
// action text comes from known states, never from a model.

import type { TicketState } from "@superagent/contracts";
import type { Store } from "../store/store.js";
import { resolveWorkItemStatus, type WorkItemFacts } from "./work-item-status.js";
import { computeWorkItemProgress, type WorkItemStepFact } from "./work-item-progress.js";
import { readTicketAcceptance } from "./work-item-acceptance.js";
import { hasCurrentOverallAcceptance } from "./overall-acceptance.js";

export interface ProjectedWorkItem {
  id: string;
  title: string;
  projectId: string;
  revision: number;
  state: ReturnType<typeof resolveWorkItemStatus>["state"];
  phase: string | null;
  done: number | null;
  total: number | null;
  runningCount: number;
  pendingDecisionCount: number;
  blockers: string[];
  note: string | null;
  lastFact: string | null;
  factAt: string | null;
  currentAction: string | null;
  nextAction: string | null;
  nextActor: string | null;
  /** Safe references only: "<ticket>/event/<seq>" style, resolvable by the authenticated endpoint. */
  evidenceRefs: string[];
  /** True when steps are done but the overall acceptance is missing. */
  awaitingOverallAcceptance: boolean;
  createdAt: string;
}

interface TicketRow {
  ticket_id: string;
  step_id: string | null;
  role: string;
  attempt: number;
}

/**
 * Project one work item. `pendingDecisionCount` is supplied by the caller from real, actionable
 * pending items (it is never guessed from WAITING_INPUT/WAITING_TRIGGER).
 */
export function projectWorkItem(store: Store, itemId: string, pendingDecisionCount = 0): ProjectedWorkItem | null {
  const item = store.getWorkItem(itemId);
  if (!item) return null;
  const revision = store.latestWorkItemRevision(itemId);
  if (!revision) return null;

  // One batched read for every ticket mapping of the current revision.
  const rows = store.db.prepare(
    "SELECT ticket_id, step_id, role, attempt FROM work_item_tickets WHERE item_id=? AND revision=?",
  ).all(itemId, revision.revision) as unknown as Array<TicketRow>;
  // Normalize to the latest attempt per logical step; an old failed attempt never overrides
  // the latest valid delivery. Standalone tickets (no step) each count individually.
  const byStep = new Map<string, typeof rows>();
  const standaloneRows: typeof rows = [];
  for (const row of rows) {
    if (row.step_id === null || row.role !== "step") { standaloneRows.push(row); continue; }
    const list = byStep.get(row.step_id) ?? [];
    list.push(row);
    byStep.set(row.step_id, list);
  }
  const latestStepRows: typeof rows = [];
  for (const list of byStep.values()) {
    latestStepRows.push([...list].sort((a, b) => b.attempt - a.attempt)[0]!);
  }
  const effectiveRows = [...latestStepRows, ...standaloneRows];
  const stepCount = byStep.size;
  const effectiveIds = effectiveRows.map((row) => row.ticket_id);

  // Batched task states for the effective (latest-attempt) tickets only.
  const placeholders = effectiveIds.length ? effectiveIds.map(() => "?").join(",") : "''";
  const taskRows = effectiveIds.length
    ? (store.db.prepare(`SELECT id, state FROM tasks WHERE id IN (${placeholders})`).all(...effectiveIds) as unknown as Array<{ id: string; state: string }>)
    : [];
  const stateById = new Map(taskRows.map((row) => [row.id, row.state as TicketState]));

  const ticketStates = effectiveRows.map((row) => stateById.get(row.ticket_id)).filter((s): s is TicketState => Boolean(s));
  const cancelled = store.db.prepare(
    "SELECT COUNT(*) AS c FROM work_item_events WHERE item_id=? AND kind='plan_cancelled'",
  ).get(itemId) as { c: number };
  const runningAfterCancel = ticketStates.filter((s) =>
    ["PREPARING", "RUNNING", "VERIFYING", "WAITING_REVIEW", "REVIEWING", "WAITING_INPUT", "WAITING_TRIGGER"].includes(s)).length;

  // Acceptance facts per effective ticket, read from the stored authoritative results only.
  const acceptanceFacts = effectiveIds.map((ticketId) => ({ ticketId, fact: readTicketAcceptance(store, ticketId) }));
  const validDeliveries = acceptanceFacts.filter((entry) => entry.fact.verdict === "valid");
  const invalidated = acceptanceFacts.some((entry) => entry.fact.verdict === "invalidated");

  const allEffectiveDelivered = effectiveIds.length > 0 && validDeliveries.length === effectiveIds.length;
  const hasOverall = hasCurrentOverallAcceptance(store, itemId, revision.revision);
  // A standalone item is accepted by its valid delivery; a plan item additionally needs the
  // overall-acceptance record. Steps delivered without it show "待整体验收", never "accepted".
  const facts: WorkItemFacts = {
    ticketStates,
    pendingDecisionCount,
    awaitingOverallAcceptance: allEffectiveDelivered && stepCount > 0 && !hasOverall,
    evidenceInvalidated: invalidated,
    hasValidReplacement: !invalidated,
    cancelled: Number(cancelled.c) > 0,
    runningAfterCancel,
    acceptanceComplete: allEffectiveDelivered && (stepCount === 0 || hasOverall),
  };
  const status = resolveWorkItemStatus(facts);

  // Step titles come from the persisted plan steps when the mapping references one.
  const stepTitleById = new Map<string, string>();
  const stepIds = [...new Set(rows.map((row) => row.step_id).filter((id): id is string => id !== null))];
  if (stepIds.length) {
    const stepPlaceholders = stepIds.map(() => "?").join(",");
    const stepRows = store.db.prepare(
      `SELECT id, title FROM assistant_plan_steps WHERE id IN (${stepPlaceholders})`,
    ).all(...stepIds) as unknown as Array<{ id: string; title: string }>;
    for (const row of stepRows) stepTitleById.set(row.id, row.title);
  }

  // Step facts from the latest attempt of each logical step.
  const stepFacts: WorkItemStepFact[] = latestStepRows
    .map((row) => {
      const state = stateById.get(row.ticket_id) ?? null;
      const acceptance = acceptanceFacts.find((entry) => entry.ticketId === row.ticket_id);
      return {
        stepId: row.step_id!,
        stepKey: row.step_id!,
        title: stepTitleById.get(row.step_id!) ?? row.step_id!,
        latestTicketState: state,
        deliveredWithValidEvidence: acceptance?.fact.verdict === "valid" && state === "DELIVERED",
        hasValidReplacement: acceptance?.fact.verdict !== "invalidated",
        necessary: true,
        runningState: state,
      };
    });
  const progress = computeWorkItemProgress(stepFacts);

  // Last fact and safe evidence references from the newest portion of the event stream. Reading
  // newest-first avoids turning the 200th oldest event into "last fact" on a long-lived item.
  const events = store.db.prepare(
    `SELECT seq, kind, occurred_at FROM work_item_events
     WHERE item_id=? ORDER BY seq DESC LIMIT 200`,
  ).all(itemId) as unknown as Array<{ seq: number; kind: string; occurred_at: string }>;
  const lastFactEvent = events[0] ?? null;
  const evidenceRefs = events
    .filter((event) => event.kind === "delivered" || event.kind === "ticket_bound")
    .slice(0, 10)
    .reverse()
    .map((event) => `${itemId}/event/${Number(event.seq)}`);

  return {
    id: item.id,
    title: item.title,
    projectId: item.projectId,
    revision: revision.revision,
    state: status.state,
    phase: status.phase,
    done: progress.done,
    total: progress.total,
    runningCount: status.runningCount,
    pendingDecisionCount,
    blockers: status.blockers,
    note: status.note,
    lastFact: lastFactEvent ? String(lastFactEvent.kind) : null,
    factAt: lastFactEvent ? String(lastFactEvent.occurred_at) : null,
    currentAction: progress.currentAction,
    nextAction: progress.nextAction,
    nextActor: progress.nextActor,
    evidenceRefs,
    awaitingOverallAcceptance: facts.awaitingOverallAcceptance,
    createdAt: item.createdAt,
  };
}
