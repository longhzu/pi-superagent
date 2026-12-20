// P1-009: request the stop of the confirmed in-flight Tickets (03-ATOMIC-TASKS.md P1-009).
// Only the confirmed set is touched; an unconfirmed Ticket or another target is never reached.
// The stop adapter is the existing Scheduler.cancel/Worker path; a timeout is never "stopped".

import type { TicketStopResult } from "@superagent/contracts";
import type { StopConfirmationRecord, Store } from "../store/store.js";
import type { StopExecutionResult } from "./stop-execution.js";
import { buildStopPreview } from "./stop-preview.js";

export interface StopTicketOutcome {
  ticketId: string;
  result: TicketStopResult;
  note: string | null;
}

/**
 * P1-008 records how many Tickets were in flight when further dispatch stopped. For a command
 * that also requested in-flight stops, the response must reflect what is actually left after the
 * per-ticket attempts; otherwise the UI can keep saying "2 running" after one or both stopped.
 * `fullyCancelled` still requires persisted proof: no current in-flight Ticket and a stopped
 * outcome for every confirmed Ticket.
 */
export function finalizeStopInFlightExecution(
  store: Store,
  confirmation: StopConfirmationRecord,
  execution: StopExecutionResult,
  outcomes: StopTicketOutcome[],
): StopExecutionResult {
  if (!execution.ok || confirmation.mode !== "stopIncludingInFlight") return execution;
  const fresh = buildStopPreview(store, { itemId: confirmation.itemId });
  // If a fresh preview cannot be read, keep the conservative pre-attempt count.
  const stillRunning = fresh ? fresh.inFlightTickets.length : confirmation.ticketIds.length;
  const stoppedIds = new Set(
    outcomes.filter((outcome) => outcome.result === "stopped").map((outcome) => outcome.ticketId),
  );
  const everyConfirmedStopped = confirmation.ticketIds.length > 0
    && confirmation.ticketIds.every((ticketId) => stoppedIds.has(ticketId));
  return {
    ...execution,
    stillRunning,
    fullyCancelled: stillRunning === 0 && everyConfirmedStopped,
  };
}

/** The existing Scheduler.cancel/Worker stop path, injected so the execution is testable. */
export type StopTicketAdapter = (ticketId: string) => Promise<StopTicketOutcome>;

const TERMINAL = new Set(["DELIVERED", "CANCELLED", "FAILED", "PARTIAL", "INTERRUPTED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"]);

function persistReceipt(
  store: Store,
  confirmation: StopConfirmationRecord,
  actor: string,
  outcome: StopTicketOutcome,
): void {
  const seq = store.recordStopReceipt({
    ticketId: outcome.ticketId, itemId: confirmation.itemId, revision: confirmation.revision,
    confirmationId: confirmation.id, result: outcome.result, note: outcome.note,
  });
  store.appendWorkItemEvent({
    itemId: confirmation.itemId, revision: confirmation.revision, kind: "ticket_stop_receipt",
    actor, sourceKind: "stop_confirmation", sourceId: `stop-receipt:${confirmation.id}:${outcome.ticketId}:${seq}`,
    payload: { ticketId: outcome.ticketId, result: outcome.result, note: outcome.note },
  });
}

/**
 * Atomically claim one stop attempt. The processing receipt is written before any external call,
 * so two concurrent requests (or a crash after the worker accepted the request) cannot duplicate
 * the side effect. A final receipt proves the attempt ended; `retry` allows a later explicit
 * retry only for failed/unknown attempts that are still in flight.
 */
function claimAttempt(
  store: Store,
  confirmation: StopConfirmationRecord,
  ticketId: string,
  retry: boolean,
): { claimed: boolean; existing: StopTicketOutcome | null } {
  return store.transaction(() => {
    const existing = store.latestStopReceiptForConfirmation(confirmation.id, ticketId);
    if (existing) {
      const canRetry = retry && (existing.result === "failed" || existing.result === "unknown");
      if (!canRetry) {
        return {
          claimed: false,
          existing: { ticketId, result: existing.result, note: existing.note },
        };
      }
    }
    const processing: StopTicketOutcome = { ticketId, result: "processing", note: "stop_request_in_progress" };
    persistReceipt(store, confirmation, confirmation.actor, processing);
    return { claimed: true, existing: null };
  });
}

/**
 * Never trust an adapter's success string by itself. The persisted Ticket is the authority: only
 * CANCELLED proves the worker/control path finished; concurrent delivery is reported as unknown,
 * and a still-active or merely-requested Ticket remains processing.
 */
function verifyOutcome(
  store: Store,
  ticketId: string,
  reported: StopTicketOutcome,
): StopTicketOutcome {
  let task;
  try { task = store.getTask(ticketId); } catch { task = null; }
  if (!task) return { ticketId, result: "unknown", note: "ticket_not_found" };
  if (task.state === "CANCELLED") {
    return { ticketId, result: "stopped", note: reported.note ?? null };
  }
  if (TERMINAL.has(task.state)) {
    return { ticketId, result: "unknown", note: `already_${task.state.toLowerCase()}` };
  }
  if (reported.result === "failed" || reported.result === "unknown") return reported;
  return { ticketId, result: "processing", note: reported.note ?? "cancellation_not_confirmed" };
}

async function stopOne(
  store: Store,
  confirmation: StopConfirmationRecord,
  actor: string,
  ticketId: string,
  stopTicket: StopTicketAdapter,
  retry: boolean,
): Promise<StopTicketOutcome | null> {
  // A replayed or concurrently-delivered request reuses the durable attempt. This check comes
  // before reading live Ticket state because the Ticket may have moved after the first request.
  const prior = store.latestStopReceiptForConfirmation(confirmation.id, ticketId);
  if (prior && !(retry && (prior.result === "failed" || prior.result === "unknown"))) {
    return { ticketId, result: prior.result, note: prior.note };
  }

  // An unknown or already-terminal Ticket is not stopped; report the fact, never fake a stop.
  let task;
  try { task = store.getTask(ticketId); } catch { task = null; }
  if (!task || TERMINAL.has(task.state)) {
    const result: StopTicketOutcome = {
      ticketId, result: "unknown", note: task ? `already_${task.state.toLowerCase()}` : "ticket_not_found",
    };
    persistReceipt(store, confirmation, actor, result);
    return result;
  }

  const claim = claimAttempt(store, confirmation, ticketId, retry);
  if (!claim.claimed) return claim.existing;

  let outcome: StopTicketOutcome;
  try {
    outcome = await stopTicket(ticketId);
  } catch (error) {
    outcome = {
      ticketId, result: "failed",
      note: error instanceof Error ? error.message : String(error),
    };
  }
  const verified = verifyOutcome(store, ticketId, outcome);
  persistReceipt(store, confirmation, actor, verified);
  return verified;
}

export async function executeStopInFlight(
  store: Store,
  confirmation: StopConfirmationRecord,
  actor: string,
  stopTicket: StopTicketAdapter,
): Promise<StopTicketOutcome[]> {
  if (confirmation.actor !== actor) {
    // An over-reaching actor stops nothing; every confirmed Ticket reports the mismatch as a fact.
    return confirmation.ticketIds.map((ticketId) => ({
      ticketId, result: "failed" as TicketStopResult, note: "confirmation_actor_mismatch",
    }));
  }
  const outcomes: StopTicketOutcome[] = [];
  for (const ticketId of confirmation.ticketIds) {
    // One Ticket failing never aborts the others; each result is persisted independently.
    const outcome = await stopOne(store, confirmation, actor, ticketId, stopTicket, false);
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}

/**
 * P1-010: retry only the confirmed Tickets whose latest receipt is unknown/failed and which are
 * still in flight. A stopped or terminal Ticket is never retried; a replay of an unchanged set
 * reuses the command and performs no new side effect beyond the retryable ones.
 */
export async function retryStopInFlight(
  store: Store,
  confirmation: StopConfirmationRecord,
  actor: string,
  stopTicket: StopTicketAdapter,
): Promise<StopTicketOutcome[]> {
  if (confirmation.actor !== actor) return [];
  const retryable = new Set(store.retryableStopTickets(confirmation.id));
  const outcomes: StopTicketOutcome[] = [];
  for (const ticketId of confirmation.ticketIds) {
    if (!retryable.has(ticketId)) continue;
    const outcome = await stopOne(store, confirmation, actor, ticketId, stopTicket, true);
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}
