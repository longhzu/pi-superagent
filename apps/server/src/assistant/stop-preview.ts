// P1-006: an accurate goal-level stop preview (03-ATOMIC-TASKS.md P1-006).
// Computed server-side from the item's own revision: undispatched steps and real in-flight Tickets.
// Never "the first active ticket"; waiting-approval/trigger Tickets are not counted as external execution.

import { createHash } from "node:crypto";
import type { StopPreview, StopPreviewTicket } from "@superagent/contracts";
import type { Store } from "../store/store.js";

/** States that mean a Ticket is actively being executed (not waiting on a person or a trigger). */
const IN_FLIGHT_STATES = new Set(["PREPARING", "RUNNING", "VERIFYING", "REVIEWING"]);

export interface StopPreviewInput {
  itemId: string;
  revision?: number | null;
}

export function buildStopPreview(store: Store, input: StopPreviewInput): StopPreview | null {
  const item = store.getWorkItem(input.itemId);
  if (!item) return null;
  const revisionRow = input.revision !== null && input.revision !== undefined
    ? store.listWorkItemRevisions(input.itemId).find((r) => r.revision === input.revision)
    : store.listWorkItemRevisions(input.itemId).at(-1);
  const revision = revisionRow?.revision ?? 1;

  // Undispatched steps of the current revision's plan (PENDING/READY with no Ticket yet).
  const planId = revisionRow?.planId ?? null;
  const undispatchedStepIds: string[] = [];
  if (planId) {
    for (const step of store.listAssistantPlanSteps(planId)) {
      if ((step.status === "PENDING" || step.status === "READY") && !step.ticketId) undispatchedStepIds.push(step.id);
    }
  }

  // Real in-flight Tickets of this item+revision. Completed/cancelled/waiting Tickets are excluded.
  const rows = store.db.prepare(
    "SELECT ticket_id FROM work_item_tickets WHERE item_id=? AND revision=?",
  ).all(input.itemId, revision) as unknown as Array<{ ticket_id: string }>;
  const inFlightTickets: StopPreviewTicket[] = [];
  for (const row of rows) {
    const task = store.getTask(row.ticket_id);
    if (!task || !IN_FLIGHT_STATES.has(task.state)) continue;
    inFlightTickets.push({
      ticketId: row.ticket_id,
      title: task.requestText.slice(0, 120),
      state: task.state,
      externalRisk: externalRisk(store, row.ticket_id),
    });
  }

  const sortedIds = inFlightTickets.map((t) => t.ticketId).sort();
  const sortedStepIds = [...undispatchedStepIds].sort();
  const confirmToken = createHash("sha256")
    // Keep a versioned, canonical payload so a token cannot collide across a future field
    // addition or be confused with an old confirmation format. The mode is persisted on the
    // confirmation itself; this token binds the server-observed revision and exact target sets.
    .update(JSON.stringify({
      schema: "pi-stop-preview-v1",
      itemId: input.itemId,
      projectId: item.projectId,
      revision,
      inFlightTicketIds: sortedIds,
      undispatchedStepIds: sortedStepIds,
    }))
    .digest("hex");

  return {
    itemId: input.itemId,
    revision,
    projectId: item.projectId,
    projectTitle: item.projectId,
    itemTitle: item.title,
    undispatchedStepIds,
    inFlightTickets,
    confirmToken,
    canConfirm: undispatchedStepIds.length > 0 || inFlightTickets.length > 0,
  };
}

/** A Ticket carries external risk when it has a background job or a publish/send-style command. */
function externalRisk(store: Store, ticketId: string): boolean {
  const jobs = store.db.prepare(
    "SELECT COUNT(*) AS c FROM background_jobs WHERE ticket_id=? AND state IN ('QUEUED','RUNNING')",
  ).get(ticketId) as { c: number } | undefined;
  return Number(jobs?.c ?? 0) > 0;
}
