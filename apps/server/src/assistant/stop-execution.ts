// P1-008: execute "stop further dispatch" (03-ATOMIC-TASKS.md P1-008).
// Reuses the existing plan cancellation mechanism; never deletes history or in-flight Tickets,
// never fakes a whole-plan "stopped everything". Only when nothing is in flight may the item be
// marked fully cancelled. A replay performs zero additional actions.

import type { StopConfirmationRecord } from "../store/store.js";
import type { Store } from "../store/store.js";
import { buildStopPreview } from "./stop-preview.js";

export interface StopExecutionResult {
  ok: boolean;
  /** Tickets still in flight after the stop; a non-zero value means the item is not fully cancelled. */
  stillRunning: number;
  /** True only when nothing is in flight and the whole item is cancelled. */
  fullyCancelled: boolean;
  /** Number of undispatched steps whose further-dispatch eligibility was cancelled. */
  cancelledSteps: number;
  reason: string | null;
}

export function executeStopFurtherDispatch(store: Store, confirmation: StopConfirmationRecord, actor: string): StopExecutionResult {
  if (confirmation.actor !== actor) {
    return { ok: false, stillRunning: 0, fullyCancelled: false, cancelledSteps: 0, reason: "confirmation_actor_mismatch" };
  }
  // A lost response or a double-click replays the same persisted confirmation. The first
  // execution's structured result is authoritative; checking the now-changed preview again
  // would incorrectly call a successful replay stale.
  const priorRows = store.db.prepare(
    `SELECT payload_json FROM work_item_events
     WHERE source_kind='stop_confirmation' AND source_id=? AND kind='stop_further_dispatch'
     ORDER BY seq DESC LIMIT 1`,
  ).all(`stop:${confirmation.id}`) as Array<{ payload_json: string | null }>;
  const prior = priorRows[0]?.payload_json ? JSON.parse(priorRows[0].payload_json) as Record<string, unknown> : null;
  if (prior) {
    return {
      ok: true,
      stillRunning: Number(prior.stillRunning ?? 0),
      fullyCancelled: prior.fullyCancelled === true,
      cancelledSteps: Number(prior.cancelledSteps ?? 0),
      reason: null,
    };
  }

  const latestRevision = store.latestWorkItemRevision(confirmation.itemId);
  if (!latestRevision || latestRevision.revision !== confirmation.revision) {
    return { ok: false, stillRunning: 0, fullyCancelled: false, cancelledSteps: 0, reason: "stale_revision" };
  }
  // The confirmation must still bind to the current preview: a changed set or revision is stale.
  const preview = buildStopPreview(store, { itemId: confirmation.itemId, revision: confirmation.revision });
  if (!preview) return { ok: false, stillRunning: 0, fullyCancelled: false, cancelledSteps: 0, reason: "item_not_found" };
  if (preview.confirmToken !== confirmation.confirmToken) {
    return { ok: false, stillRunning: preview.inFlightTickets.length, fullyCancelled: false, cancelledSteps: 0, reason: "stale_confirmation" };
  }

  const revisionRow = store.listWorkItemRevisions(confirmation.itemId).find((r) => r.revision === confirmation.revision);
  const planId = revisionRow?.planId ?? null;
  let cancelledSteps = 0;
  if (planId) {
    const rawPlan = store.db.prepare("SELECT actor FROM assistant_plans WHERE id=?").get(planId) as { actor?: string } | undefined;
    if (!rawPlan) {
      return { ok: false, stillRunning: preview.inFlightTickets.length, fullyCancelled: false, cancelledSteps: 0, reason: "plan_not_found" };
    }
    if (String(rawPlan.actor) !== actor) {
      return { ok: false, stillRunning: preview.inFlightTickets.length, fullyCancelled: false, cancelledSteps: 0, reason: "plan_access_denied" };
    }
    // Reuse the existing plan cancellation: PENDING/READY steps are skipped, in-flight Tickets keep
    // their own lifecycle. The plan is not faked as "all stopped".
    const plan = store.getAssistantPlan(planId, actor);
    if (plan && plan.status !== "CANCELLED" && plan.status !== "COMPLETED" && plan.status !== "FAILED") {
      const result = store.cancelAssistantPlan(planId, actor);
      cancelledSteps = result.skippedSteps;
    }
  }

  const stillRunning = preview.inFlightTickets.length;
  // Fully cancelled only when nothing is in flight and every undispatched step lost eligibility.
  const fullyCancelled = stillRunning === 0 && cancelledSteps >= preview.undispatchedStepIds.length;

  // Persist the business side effect and its audit fact in one transaction. The unique source
  // id still protects against a duplicate event if the caller races another replay.
  store.transaction(() => {
    store.appendWorkItemEvent({
      itemId: confirmation.itemId, revision: confirmation.revision, kind: "stop_further_dispatch",
      actor, sourceKind: "stop_confirmation", sourceId: `stop:${confirmation.id}`,
      payload: { mode: confirmation.mode, stillRunning, cancelledSteps, fullyCancelled },
    });
  });

  return { ok: true, stillRunning, fullyCancelled, cancelledSteps, reason: null };
}
