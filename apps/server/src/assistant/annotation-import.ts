// P2-008: idempotent annotation import (03-ATOMIC-TASKS.md P2-008).
// The import service re-validates actor, project, ticket, review session, candidate version,
// repo-relative path and note version before the original write protection persists once. A client
// never self-reports its actor, candidate or an absolute path into the ledger.

import type { AnnotationDraft } from "@superagent/contracts";
import type { Store } from "../store/store.js";
import { normaliseAnnotationDraft, validateAnnotationDraft, type AnnotationValidationContext } from "./annotation-draft.js";

export interface ImportContext {
  actor: string;
  projectId: string;
  itemId: string;
  ticketId: string;
  /** The server-side review session is the authority for candidate, actor and scope. */
  reviewSessionId: string;
  fileLineCounts: Record<string, number>;
  /**
   * Re-check the mutable workspace inside the database transaction. The import is rolled back if
   * the candidate changes before commit, so an old workspace fingerprint can never persist a row.
   */
  assertCandidateCurrent?: () => boolean;
}

export interface ImportResult {
  ok: boolean;
  reason: string | null;
  id: string | null;
  duplicate: boolean;
}

class CandidateChangedDuringImport extends Error {}

export function importAnnotationDraft(store: Store, draft: AnnotationDraft, context: ImportContext): ImportResult {
  try {
    return store.transaction(() => {
      if (context.assertCandidateCurrent && !context.assertCandidateCurrent()) {
        return { ok: false, reason: "review_session_stale", id: null, duplicate: false };
      }
      return importWithinTransaction(store, draft, context);
    });
  } catch (error) {
    if (error instanceof CandidateChangedDuringImport) {
      return { ok: false, reason: "review_session_stale", id: null, duplicate: false };
    }
    throw error;
  }
}

function importWithinTransaction(store: Store, draft: AnnotationDraft, context: ImportContext): ImportResult {
  const session = store.getReviewSession(context.reviewSessionId);
  if (!session) return { ok: false, reason: "review_session_not_found", id: null, duplicate: false };
  if (session.status !== "current") return { ok: false, reason: `review_session_${session.status}`, id: null, duplicate: false };
  if (session.actor !== context.actor || session.projectId !== context.projectId
    || session.itemId !== context.itemId || session.ticketId !== context.ticketId) {
    return { ok: false, reason: "review_session_scope_mismatch", id: null, duplicate: false };
  }
  const mapping = store.db.prepare(
    "SELECT item_id FROM work_item_tickets WHERE ticket_id=?",
  ).get(context.ticketId) as { item_id: string } | undefined;
  if (!mapping || mapping.item_id !== context.itemId) {
    return { ok: false, reason: "ticket_item_mismatch", id: null, duplicate: false };
  }
  // Re-validate against the mapped files and the known note set.
  const validationContext: AnnotationValidationContext = {
    fileLineCounts: context.fileLineCounts,
  };
  const rejections = validateAnnotationDraft(draft, validationContext);
  if (rejections.length > 0) {
    return { ok: false, reason: rejections[0]!.code, id: null, duplicate: false };
  }
  // The server binds the actor, project, ticket and candidate; a self-reported mismatch is refused.
  if (draft.ticketId !== session.ticketId) return { ok: false, reason: "ticket_mismatch", id: null, duplicate: false };
  if (draft.candidate !== session.candidateKey) {
    return { ok: false, reason: "stale_candidate", id: null, duplicate: false };
  }
  const normalised = normaliseAnnotationDraft(draft);
  const existing = store.db.prepare(
    `SELECT id, version, body, file, line_start, line_end, source, dedup_key
     FROM annotation_imports WHERE note_id=? AND candidate=? ORDER BY version DESC, id`,
  ).all(normalised.noteId, session.candidateKey) as Array<Record<string, unknown>>;
  const sameVersion = existing.find((row) => Number(row.version) === normalised.version);
  if (sameVersion) {
    if (String(sameVersion.dedup_key) !== normalised.dedupKey) {
      return { ok: false, reason: "version_conflict", id: null, duplicate: false };
    }
    if (context.assertCandidateCurrent && !context.assertCandidateCurrent()) {
      return { ok: false, reason: "review_session_stale", id: null, duplicate: false };
    }
    return { ok: true, reason: null, id: String(sameVersion.id), duplicate: true };
  }
  if (existing.some((row) => Number(row.version) > normalised.version)) {
    return { ok: false, reason: "stale_version", id: null, duplicate: false };
  }
  if (context.assertCandidateCurrent && !context.assertCandidateCurrent()) {
    return { ok: false, reason: "review_session_stale", id: null, duplicate: false };
  }
  const result = store.importAnnotationDraft({
    noteId: normalised.noteId, version: normalised.version, ticketId: context.ticketId,
    itemId: context.itemId, projectId: context.projectId, actor: context.actor,
    reviewSessionId: session.id,
    candidate: session.candidateKey,
    file: normalised.file, lineStart: normalised.lineRange.start, lineEnd: normalised.lineRange.end,
    body: normalised.body, source: normalised.source, dedupKey: normalised.dedupKey,
  });
  if (context.assertCandidateCurrent && !context.assertCandidateCurrent()) {
    throw new CandidateChangedDuringImport();
  }
  return { ok: true, reason: null, id: result.id, duplicate: result.duplicate };
}
