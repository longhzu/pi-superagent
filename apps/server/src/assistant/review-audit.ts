// P2-012: the complete review audit trail (03-ATOMIC-TASKS.md P2-012).
// Review versions, imports/re-locations, edits, user confirmations, ticket inputs and rework links
// are queryable as one traceable timeline, under the original project permission and paginated.
// No credential, full source or log is stored; an Arca local event never enters a completed state
// directly; the original annotation and the user-edited version are never confused.

import type { Store } from "../store/store.js";
import type { SQLInputValue } from "node:sqlite";

export type ReviewAuditKind =
  | "annotation_imported"
  | "feedback_confirmed"
  | "feedback_submitted"
  | "rework_linked";

export interface ReviewAuditEntry {
  key: string;
  kind: ReviewAuditKind;
  itemId: string;
  projectId: string;
  ticketId: string | null;
  noteId: string | null;
  candidate: string | null;
  actor: string | null;
  at: string;
  reason: string | null;
}

export interface ReviewAuditPage {
  entries: ReviewAuditEntry[];
  nextCursor: string | null;
  total: number;
}

export interface ReviewAuditQuery {
  projectId?: string;
  itemId?: string;
  actor?: string;
  afterKey?: string | null;
  limit?: number;
}

export class ReviewAuditCursorError extends Error {
  readonly code = "REVIEW_AUDIT_CURSOR_INVALID";
  constructor(cursor: string) {
    super(`Unknown review audit cursor: ${cursor}`);
    this.name = "ReviewAuditCursorError";
  }
}

/**
 * Build the review audit timeline from the annotation imports and the unified work-item event
 * stream. A duplicate import never duplicates an event (the unique dedup key), and an expired or
 * failed action keeps its reason. The query is scoped by project/item/actor and paginated by key.
 */
export function buildReviewAudit(store: Store, query: ReviewAuditQuery = {}): ReviewAuditPage {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
  const afterKey = query.afterKey ?? "";
  const entries: ReviewAuditEntry[] = [];

  // Annotation imports: one entry per imported note; the dedup key means a replay adds no row.
  const importClauses = ["1=1"];
  const importArgs: SQLInputValue[] = [];
  if (query.projectId) { importClauses.push("project_id=?"); importArgs.push(query.projectId); }
  if (query.itemId) { importClauses.push("item_id=?"); importArgs.push(query.itemId); }
  if (query.actor) { importClauses.push("actor=?"); importArgs.push(query.actor); }
  const importRows = store.db.prepare(
    `SELECT id, item_id, project_id, ticket_id, note_id, candidate, actor, created_at
     FROM annotation_imports WHERE ${importClauses.join(" AND ")} ORDER BY created_at, id`,
  ).all(...importArgs) as Array<Record<string, unknown>>;
  for (const row of importRows) {
    entries.push({
      key: `import:${String(row.id)}`,
      kind: "annotation_imported",
      itemId: String(row.item_id),
      projectId: String(row.project_id),
      ticketId: row.ticket_id ? String(row.ticket_id) : null,
      noteId: row.note_id ? String(row.note_id) : null,
      candidate: row.candidate ? String(row.candidate) : null,
      actor: row.actor ? String(row.actor) : null,
      at: String(row.created_at),
      reason: null,
    });
  }

  // Feedback submissions from the unified event stream: the confirmation and the ticket input.
  const eventClauses = ["e.kind IN ('feedback_submitted','rework_linked')"];
  const eventArgs: SQLInputValue[] = [];
  if (query.projectId) { eventClauses.push("w.project_id=?"); eventArgs.push(query.projectId); }
  if (query.itemId) { eventClauses.push("e.item_id=?"); eventArgs.push(query.itemId); }
  if (query.actor) { eventClauses.push("e.actor=?"); eventArgs.push(query.actor); }
  const eventRows = store.db.prepare(
    `SELECT e.seq, e.item_id, e.actor, e.kind, e.occurred_at, e.payload_json, w.project_id
     FROM work_item_events e JOIN work_items w ON w.id=e.item_id
     WHERE ${eventClauses.join(" AND ")} ORDER BY e.seq`,
  ).all(...eventArgs) as Array<Record<string, unknown>>;
  const projectOf = new Map<string, string>();
  for (const row of importRows) projectOf.set(String(row.item_id), String(row.project_id));
  for (const row of eventRows) {
    const itemId = String(row.item_id);
    const payload = row.payload_json ? JSON.parse(String(row.payload_json)) as Record<string, unknown> : {};
    entries.push({
      key: `event:${String(row.seq)}`,
      kind: row.kind === "rework_linked" ? "rework_linked" : "feedback_submitted",
      itemId,
      projectId: projectOf.get(itemId) ?? String(row.project_id ?? ""),
      ticketId: payload.ticketId ? String(payload.ticketId) : null,
      noteId: Array.isArray(payload.noteIds) && payload.noteIds.length > 0 ? String(payload.noteIds[0]) : null,
      candidate: payload.candidate ? String(payload.candidate) : null,
      actor: row.actor ? String(row.actor) : null,
      at: String(row.occurred_at),
      reason: payload.reason ? String(payload.reason) : null,
    });
  }

  // Stable order by time then key, then paginate by key.
  entries.sort((a, b) => (a.at === b.at ? a.key.localeCompare(b.key) : a.at.localeCompare(b.at)));
  let start = 0;
  if (afterKey) {
    const index = entries.findIndex((entry) => entry.key === afterKey);
    if (index < 0) throw new ReviewAuditCursorError(afterKey);
    start = index + 1;
  }
  const page = entries.slice(start, start + limit);
  const nextIndex = start + limit;
  return {
    entries: page,
    nextCursor: nextIndex < entries.length ? page[page.length - 1]!.key : null,
    total: entries.length,
  };
}
