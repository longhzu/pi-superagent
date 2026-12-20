// P0-023: idempotent, resumable backfill of work items and first revisions for pre-P0-014
// assistant plans. Runs in batches; each batch commits on its own so an interruption keeps the
// completed batches and the next run continues from the breakpoint. Running it twice over the
// same database yields the same counts. Old tables are never modified; the model summary is
// never written into the original-request field; titles and times are never merge keys.

import type { Store } from "../store/store.js";

export interface BackfillOptions {
  /** Plans per batch. */
  batchSize?: number;
  /** Stop after this many plans (for resumable batches); unlimited when omitted. */
  maxPlans?: number;
}

export interface BackfillReport {
  /** Plans processed in this run (attempted). */
  processed: number;
  /** Work items created in this run. */
  created: number;
  /** Work items already present (replay). */
  existing: number;
  /** Plans whose original request could not be proven and were marked as a history summary. */
  historySummary: number;
  /** Historical step Tickets safely re-bound to their item in this run. */
  stepTicketsBound: number;
  /** Historical step Tickets conflicting with another item (isolated, not guessed). */
  stepTicketsIsolated: number;
  /** Whether every eligible plan is now covered. */
  complete: boolean;
  /** The plan id to resume from, when more plans remain. */
  resumeAfterPlanId: string | null;
}

interface LegacyPlanRow {
  id: string;
  session_id: string;
  project_id: string;
  actor: string;
  title: string;
  summary: string;
  status: string;
  created_at: string;
}

/**
 * P0-027: resumable startup reconciliation. Runs the backfill in batches without a model,
 * network or dispatch, yields between batches so unrelated reads keep serving, and commits
 * each batch on its own. An interruption keeps completed batches; a second pass adds nothing.
 * Read/new business cursors are never moved by reconciliation.
 */
export interface ReconciliationOptions {
  batchSize?: number;
  /** Yield to the event loop between batches (tests use 0; production uses a small delay). */
  yieldMs?: number;
  onBatch?: (report: { batch: number; processed: number; created: number; complete: boolean }) => void;
}

export interface ReconciliationResult {
  batches: number;
  processed: number;
  created: number;
  complete: boolean;
  coverage: "complete" | "partial";
}

export async function runWorkItemReconciliation(store: Store, options: ReconciliationOptions = {}): Promise<ReconciliationResult> {
  const batchSize = Math.min(Math.max(options.batchSize ?? 25, 1), 200);
  const yieldMs = options.yieldMs ?? 0;
  const result: ReconciliationResult = { batches: 0, processed: 0, created: 0, complete: false, coverage: "partial" };
  for (;;) {
    const planReport = backfillWorkItems(store, { batchSize });
    const standaloneReport = backfillStandaloneItems(store, { batchSize });
    result.batches += 1;
    result.processed += planReport.processed + standaloneReport.processed;
    result.created += planReport.created + standaloneReport.created;
    options.onBatch?.({ batch: result.batches, processed: planReport.processed + standaloneReport.processed, created: planReport.created + standaloneReport.created, complete: planReport.complete && standaloneReport.complete });
    result.complete = planReport.complete && standaloneReport.complete;
    if (result.complete) break;
    // Nothing was consumed in this batch: stop instead of spinning.
    if (planReport.processed === 0 && standaloneReport.processed === 0) break;
    if (yieldMs > 0) await new Promise((resolve) => setTimeout(resolve, yieldMs));
  }
  result.coverage = readBackfillCoverage(store).coverage;
  return result;
}

/**
 * P0-026: the isolation list and coverage marker for records the backfill could not safely
 * attribute. Nothing is silently dropped: every quarantined record keeps an internal reason,
 * while the public summary stays safe (no other project's titles leak).
 */
export interface QuarantineRecord {
  kind: "conflicting_owner" | "duplicate_origin" | "cross_project" | "missing_reference" | "multi_ticket_item";
  internalReason: string;
  /** Safe for external display: a reason category, never another project's title. */
  publicSummary: string;
}

export interface BackfillCoverage {
  coverage: "complete" | "partial";
  quarantined: QuarantineRecord[];
  /** Visible per-project counts of items that ARE safely attributed. */
  countsByProject: Array<{ projectId: string; items: number }>;
}

/**
 * Scan the ledger for records that cannot be safely attributed and report coverage.
 * Read-only: it never merges, deletes or rewrites the quarantined rows.
 */
export function readBackfillCoverage(store: Store): BackfillCoverage {
  const quarantined: QuarantineRecord[] = [];
  // 1. Items whose owner is not proven: no owner_actor at all.
  const ownerless = store.db.prepare(
    "SELECT id FROM work_items WHERE owner_actor IS NULL",
  ).all() as unknown as Array<{ id: string }>;
  for (const row of ownerless) {
    quarantined.push({ kind: "missing_reference", internalReason: `work item ${row.id} has no proven owner`, publicSummary: "待核实归属" });
  }
  // 2. Conflicting claims: a step Ticket whose mapped item differs from the item its plan
  // revision belongs to (the Ticket can map to only one item; the other claim is quarantined).
  const conflicting = store.db.prepare(`
    SELECT st.id AS step_id, st.ticket_id, st.plan_id, p.project_id
    FROM assistant_plan_steps st JOIN assistant_plans p ON p.id=st.plan_id
    WHERE st.ticket_id IS NOT NULL`).all() as unknown as Array<{ step_id: string; ticket_id: string; plan_id: string; project_id: string }>;
  for (const row of conflicting) {
    const mapping = store.db.prepare(
      "SELECT item_id FROM work_item_tickets WHERE ticket_id=?",
    ).get(row.ticket_id) as unknown as { item_id: string } | undefined;
    if (!mapping) {
      quarantined.push({
        kind: "missing_reference",
        internalReason: `step ${row.step_id} claims ticket ${row.ticket_id} with no mapping`,
        publicSummary: "步骤工单缺映射待核实",
      });
      continue;
    }
    const planItem = store.db.prepare(
      "SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1",
    ).get(row.plan_id) as unknown as { item_id: string } | undefined;
    if (planItem && String(planItem.item_id) !== String(mapping.item_id)) {
      quarantined.push({
        kind: "multi_ticket_item",
        internalReason: `ticket ${row.ticket_id} claimed by step ${row.step_id} (plan ${row.plan_id}) maps to another item`,
        publicSummary: "一票多目标待核实",
      });
    }
  }
  // 3. Plans whose original text was not provable are coverage-affecting history summaries.
  const summaries = store.db.prepare(
    "SELECT COUNT(*) AS c FROM work_item_events WHERE kind='history_summary'",
  ).get() as { c: number };
  // 4. Unmapped legacy tasks (provenance not provable) keep coverage partial.
  const unmapped = store.db.prepare(`
    SELECT COUNT(*) AS c FROM tasks t
    WHERE t.id NOT IN (SELECT ticket_id FROM work_item_tickets)`).get() as { c: number };
  const countsByProject = (store.db.prepare(`
    SELECT project_id, COUNT(*) AS c FROM work_items GROUP BY project_id ORDER BY project_id`) 
    .all() as unknown as Array<{ project_id: string; c: number }>) 
    .map((row) => ({ projectId: String(row.project_id), items: Number(row.c) }));
  const complete = quarantined.length === 0 && Number(summaries.c) === 0 && Number(unmapped.c) === 0;
  return { coverage: complete ? "complete" : "partial", quarantined, countsByProject };
}

/**
 * P0-025: backfill standalone work items for historical Tickets whose source event, server-side
 * attribution and project are all provable. External events, missing actors, missing projects
 * and multiple candidates are left unmapped for the isolation rules of the next task; nothing
 * is claimed for the current login user unless the source proves it.
 */
export function backfillStandaloneItems(store: Store, options: BackfillOptions = {}): {
  processed: number; created: number; existing: number; unmapped: number; complete: boolean;
} {
  const batchSize = Math.min(Math.max(options.batchSize ?? 50, 1), 500);
  const limit = options.maxPlans === undefined ? batchSize : Math.min(options.maxPlans, batchSize);
  // Tasks without a work-item mapping, oldest first.
  const rows = store.db.prepare(`
    SELECT t.id, t.project_id, t.request_text, t.created_at, e.id AS source_event_id, e.event_json
    FROM tasks t JOIN source_events e ON e.id=t.source_event_id
    WHERE t.id NOT IN (SELECT ticket_id FROM work_item_tickets)
    ORDER BY t.created_at, t.id
    LIMIT ?`).all(limit) as unknown as Array<{ id: string; project_id: string; request_text: string; created_at: string; source_event_id: string; event_json: string }>;
  const report = { processed: rows.length, created: 0, existing: 0, unmapped: 0, complete: false };
  for (const row of rows) {
    let event: { sourceKind?: string; actor?: { id?: string }; receivedAt?: string } | undefined;
    try { event = JSON.parse(row.event_json) as typeof event; } catch { event = undefined; }
    const sourceKind = event?.sourceKind;
    const actorId = event?.actor?.id;
    // Provable only for local_panel events with a confirmed actor: external or actor-less
    // history never claims an owner.
    if (sourceKind !== "local_panel" || !actorId || !row.project_id) {
      report.unmapped += 1;
      continue;
    }
    const registered = store.registerWorkItem({
      projectId: row.project_id,
      originKind: "source_event",
      originKey: row.source_event_id,
      title: row.request_text.slice(0, 200),
      originalRequest: row.request_text,
      ownerActor: actorId,
      goal: row.request_text.slice(0, 2000),
      acceptance: [],
    });
    if (registered.created) {
      store.db.prepare(`INSERT INTO work_item_tickets(ticket_id, item_id, revision, step_id, role, attempt, created_at)
        VALUES (?, ?, ?, NULL, 'standalone', 1, ?)`).run(row.id, registered.item.id, registered.revision.revision, row.created_at);
      report.created += 1;
    } else {
      report.existing += 1;
    }
  }
  const remaining = store.db.prepare(`
    SELECT COUNT(*) AS c FROM tasks t JOIN source_events e ON e.id=t.source_event_id
    WHERE t.id NOT IN (SELECT ticket_id FROM work_item_tickets)`).get() as { c: number };
  report.complete = Number(remaining.c) === 0;
  return report;
}

/**
 * Backfill one batch of legacy plans. Idempotent: a plan that already has a registered work
 * item is counted as existing and skipped, so a full repeat changes nothing.
 */
export function backfillWorkItems(store: Store, options: BackfillOptions = {}): BackfillReport {
  const batchSize = Math.min(Math.max(options.batchSize ?? 50, 1), 500);
  const limit = options.maxPlans === undefined ? batchSize : Math.min(options.maxPlans, batchSize);
  // Plans without a registered revision, oldest first for a stable breakpoint.
  const rows = store.db.prepare(`
    SELECT p.id, p.session_id, p.project_id, p.actor, p.title, p.summary, p.status, p.created_at
    FROM assistant_plans p
    WHERE p.id NOT IN (SELECT plan_id FROM work_item_revisions WHERE plan_id IS NOT NULL)
    ORDER BY p.created_at, p.id
    LIMIT ?`).all(limit) as unknown as Array<LegacyPlanRow>;

  const report: BackfillReport = {
    processed: rows.length, created: 0, existing: 0, historySummary: 0,
    stepTicketsBound: 0, stepTicketsIsolated: 0, complete: false, resumeAfterPlanId: null,
  };
  let lastId: string | null = null;
  for (const row of rows) {
    lastId = row.id;
    // The user's original text is only provable when the session has exactly one user message;
    // otherwise attribution by adjacent time or title is guessing, so the item is honestly
    // marked as a history summary and the model summary never moves into the request field.
    const userMessages = store.db.prepare(
      "SELECT id, content FROM assistant_messages WHERE session_id=? AND role='user' ORDER BY sequence",
    ).all(row.session_id) as unknown as Array<{ id: string; content: string }>;
    const firstMessage = userMessages.length === 1 ? userMessages[0]! : null;
    const originalRequest = firstMessage?.content ?? null;
    if (originalRequest === null) report.historySummary += 1;
    const steps = store.listAssistantPlanSteps(row.id);
    const registered = store.registerWorkItem({
      projectId: row.project_id,
      originKind: "assistant_plan",
      originKey: row.id,
      title: row.title.slice(0, 200),
      originalRequest,
      ownerActor: row.actor,
      sourceMessageId: firstMessage?.id ?? null,
      goal: row.summary || row.title,
      acceptance: steps.map((step) => step.title),
      planId: row.id,
    });
    if (registered.created) report.created += 1;
    else report.existing += 1;
    // P0-024: re-bind historical step Tickets from the server-side step.ticket_id column.
    // Only the persisted column and the verified source event metadata decide; titles and
    // adjacent times never do. A Ticket already mapped to another item is isolated, not guessed.
    for (const step of steps) {
      if (!step.ticketId) continue;
      const existingMapping = store.db.prepare(
        "SELECT item_id FROM work_item_tickets WHERE ticket_id=?",
      ).get(step.ticketId) as unknown as { item_id: string } | undefined;
      if (existingMapping) {
        if (String(existingMapping.item_id) === registered.item.id) continue;
        report.stepTicketsIsolated += 1;
        continue;
      }
      // Only a verifiable local_panel source event may be re-bound; external or missing
      // provenance is left unmapped instead of guessed.
      const sourceRow = store.db.prepare(`
        SELECT e.event_json FROM source_events e JOIN tasks t ON t.source_event_id=e.id WHERE t.id=?`) 
        .get(step.ticketId) as unknown as { event_json: string } | undefined;
      if (!sourceRow) { report.stepTicketsIsolated += 1; continue; }
      let sourceKind = "";
      try { sourceKind = String((JSON.parse(sourceRow.event_json) as { sourceKind?: string }).sourceKind ?? ""); } catch { sourceKind = ""; }
      if (sourceKind !== "local_panel") { report.stepTicketsIsolated += 1; continue; }
      store.bindPlanStepTicket({
        ticketId: step.ticketId, planId: row.id, stepId: step.id, projectId: row.project_id,
      });
      report.stepTicketsBound += 1;
    }
    // P0-024: a crash between submit and the local update leaves step.ticket_id empty while the
    // Ticket exists. The fixed event id in the source metadata proves the association, so the
    // mapping is recovered from the source event instead of guessing.
    for (const step of steps) {
      if (step.ticketId) continue;
      const sourceRow = store.db.prepare(`
        SELECT e.event_json, t.id AS ticket_id FROM source_events e JOIN tasks t ON t.source_event_id=e.id
        WHERE e.event_json LIKE ?`).all(`%"planId":"${row.id}"%`) as unknown as Array<{ event_json: string; ticket_id: string }>;
      for (const candidate of sourceRow) {
        let metadata: { planId?: string; stepId?: string; stepKey?: string } | undefined;
        try { metadata = (JSON.parse(candidate.event_json) as { metadata?: { planId?: string; stepId?: string; stepKey?: string } }).metadata; } catch { metadata = undefined; }
        if (!metadata || metadata.planId !== row.id || metadata.stepId !== step.id) continue;
        const existingMapping = store.db.prepare(
          "SELECT item_id FROM work_item_tickets WHERE ticket_id=?",
        ).get(candidate.ticket_id) as unknown as { item_id: string } | undefined;
        if (existingMapping) {
          if (String(existingMapping.item_id) === registered.item.id) continue;
          report.stepTicketsIsolated += 1;
          continue;
        }
        store.bindPlanStepTicket({
          ticketId: candidate.ticket_id, planId: row.id, stepId: step.id, projectId: row.project_id,
        });
        // Repair the server-side column only when no other step already holds the Ticket
        // (the partial unique index allows one Ticket per step row).
        const holder = store.db.prepare(
          "SELECT id FROM assistant_plan_steps WHERE ticket_id=? AND id<>?",
        ).get(candidate.ticket_id, step.id) as unknown as { id: string } | undefined;
        if (!holder) {
          store.db.prepare("UPDATE assistant_plan_steps SET ticket_id=?, updated_at=? WHERE id=? AND ticket_id IS NULL") 
            .run(candidate.ticket_id, new Date().toISOString(), step.id);
        }
        report.stepTicketsBound += 1;
      }
    }
    // P0-023: when the original words are not provable, mark the item honestly as a history
    // summary with an event; the model summary never moves into the original-request field.
    if (originalRequest === null) {
      store.appendWorkItemEvent({
        itemId: registered.item.id, revision: registered.revision.revision, kind: "history_summary",
        actor: "system", sourceKind: "backfill", sourceId: `backfill:${row.id}:history-summary`,
        payload: { planId: row.id, reason: "original user text not provable" },
      });
    }
  }
  // Complete when no unregistered plan remains after this batch.
  const remaining = store.db.prepare(`
    SELECT COUNT(*) AS c FROM assistant_plans p
    WHERE p.id NOT IN (SELECT plan_id FROM work_item_revisions WHERE plan_id IS NOT NULL)`).get() as { c: number };
  report.complete = Number(remaining.c) === 0;
  report.resumeAfterPlanId = report.complete ? null : lastId;
  return report;
}
