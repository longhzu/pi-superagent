// P2-011: submit confirmed feedback through the existing Pi ticket input path. The server derives
// project, review session, candidate, note provenance and actor from durable state; the request
// only selects an already-authorised item/ticket and edits/excludes imported notes.

import { createHash } from "node:crypto";
import type {
  SourceInboxEvent,
  SourceProgramFilterAudit,
  SourceSemanticFilterAudit,
} from "@superagent/contracts";
import type { Store } from "../store/store.js";
import type { FeedbackDraftEntry } from "../store/store.js";
import { TERMINAL_TICKET_STATES } from "../store/store.js";

export interface FeedbackSubmitInput {
  projectId: string;
  itemId: string;
  revision: number;
  ticketId: string;
  reviewSessionId?: string | null;
  /** Optimistic guard: must equal the server's current candidate, never a source of truth. */
  candidate: string;
  actor: string;
  entries: FeedbackDraftEntry[];
  /**
   * Re-check a mutable review candidate at the start, before writing and after the ledger write.
   * A failed final check throws out of the transaction so every feedback/rework write rolls back.
   */
  assertCandidateCurrent?: () => boolean;
}

export interface FeedbackSubmitResult {
  ok: boolean;
  reason: string | null;
  inputId: string | null;
  /** Present when a terminal Ticket is continued through an explicit, approval-gated rework Ticket. */
  reworkTicketId: string | null;
  /** True when the same confirmation was already submitted (idempotent replay). */
  duplicate: boolean;
  noteIds: string[];
}

const MAX_ENTRIES = 200;
const MAX_BODY_CHARS = 20_000;
const SECRET = /(?:secret|password|api[_-]?key|bearer)\s*[:=]/i;
const COMMAND = /^(?:rm|mv|cp|git|sudo|curl|wget|node|bash|sh|powershell|cmd)\s/m;

type FeedbackFailure =
  | "review_session_not_found"
  | "review_session_scope_mismatch"
  | "review_session_stale"
  | "expired_candidate"
  | "stale_revision"
  | "ticket_item_mismatch"
  | "ticket_terminal"
  | "invalid_entry"
  | "no_included_entries"
  | "unknown_annotation"
  | "stale_annotation";

/** Build one untrusted feedback body carrying the note source and version. */
function buildFeedbackBody(entries: FeedbackDraftEntry[], candidate: string): string {
  const lines = entries.map((entry) =>
    `[${entry.noteId} v${entry.version} src:${entry.source}] ${entry.body.trim()}`);
  return `审阅反馈（候选 ${candidate.slice(0, 12)}）：\n${lines.join("\n")}`.slice(0, 12000);
}

function fail(reason: FeedbackFailure): FeedbackSubmitResult {
  return { ok: false, reason, inputId: null, reworkTicketId: null, duplicate: false, noteIds: [] };
}

class CandidateChangedDuringSubmit extends Error {}

/**
 * Resolve one review session from durable state. An explicit id must still pass every scope check;
 * without one, the ticket's current session is selected only when it belongs to this actor/project.
 */
function resolveReviewSession(store: Store, input: FeedbackSubmitInput) {
  const sessions = input.reviewSessionId
    ? [store.getReviewSession(input.reviewSessionId)].filter((session) => session !== null)
    : store.listReviewSessions(input.itemId, input.actor, input.projectId)
        .filter((session) => session.ticketId === input.ticketId && session.status === "current")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const session = sessions[0] ?? null;
  if (!session) return { session: null, reason: "review_session_not_found" as const };
  if (session.actor !== input.actor || session.projectId !== input.projectId
    || session.itemId !== input.itemId || session.ticketId !== input.ticketId) {
    return { session: null, reason: "review_session_scope_mismatch" as const };
  }
  if (session.status !== "current") return { session: null, reason: "review_session_stale" as const };
  return { session, reason: null };
}

function validateEntries(
  store: Store,
  input: FeedbackSubmitInput,
  sessionId: string,
): { ok: true; included: FeedbackDraftEntry[] } | { ok: false; reason: FeedbackFailure } {
  if (!Array.isArray(input.entries) || input.entries.length === 0 || input.entries.length > MAX_ENTRIES) {
    return { ok: false, reason: "invalid_entry" };
  }
  const annotationRows = store.db.prepare(
    `SELECT note_id, MAX(version) AS version, MAX(source) AS source
     FROM annotation_imports
     WHERE review_session_id=? AND item_id=? AND project_id=? AND actor=? AND ticket_id=? AND candidate=?
     GROUP BY note_id`,
  ).all(
    sessionId, input.itemId, input.projectId, input.actor, input.ticketId, input.candidate,
  ) as Array<{ note_id: string; version: number; source: string }>;
  const authoritative = new Map(annotationRows.map((row) => [String(row.note_id), {
    version: Number(row.version), source: String(row.source),
  }]));

  const seen = new Set<string>();
  const included: FeedbackDraftEntry[] = [];
  for (const entry of input.entries) {
    if (!entry || typeof entry.noteId !== "string" || !entry.noteId.trim()
      || !Number.isInteger(entry.version) || entry.version < 1
      || typeof entry.body !== "string" || typeof entry.source !== "string"
      || typeof entry.included !== "boolean") {
      return { ok: false, reason: "invalid_entry" };
    }
    if (seen.has(entry.noteId)) return { ok: false, reason: "invalid_entry" };
    seen.add(entry.noteId);
    const body = entry.body.trim();
    if (!body || entry.body.length > MAX_BODY_CHARS || SECRET.test(body) || COMMAND.test(body)) {
      return { ok: false, reason: "invalid_entry" };
    }
    if (!entry.included) continue;
    if (entry.staleReason) return { ok: false, reason: "stale_annotation" };
    const source = authoritative.get(entry.noteId);
    if (!source) return { ok: false, reason: "unknown_annotation" };
    if (entry.source !== source.source || entry.version < source.version) {
      return { ok: false, reason: "unknown_annotation" };
    }
    included.push({ ...entry, body });
  }
  if (included.length === 0) return { ok: false, reason: "no_included_entries" };
  return { ok: true, included };
}

/**
 * A delivered Ticket is terminal and is never revived. Feedback that needs more work therefore
 * opens one approval-gated follow-up Ticket through the existing source-routing and follow-up-link
 * machinery. The draft keys make a retry return that same Ticket and input.
 */
function createReworkTicket(
  store: Store,
  input: FeedbackSubmitInput,
  sessionId: string,
  body: string,
  dedupKey: string,
  noteIds: string[],
): { reworkTicketId: string; inputId: string; duplicate: boolean } | null {
  const parent = store.getTask(input.ticketId);
  const report = store.getReviewReport(input.ticketId);
  if (parent.state !== "DELIVERED" || !parent.mandate || !parent.contract || !parent.proposal
    || !report || report.overall !== "PASS") {
    return null;
  }
  const now = new Date().toISOString();
  const eventId = `RWORK-${dedupKey}`;
  const threadKey = `review-feedback:${dedupKey}`;
  const thread = store.ensureReviewFeedbackThread({
    parentTicketId: input.ticketId,
    projectId: input.projectId,
    externalKey: threadKey,
    title: `Review feedback for ${input.itemId}`,
  });
  const externalEventId = `feedback:${dedupKey}`;
  const programDecision: SourceProgramFilterAudit = {
    accepted: true,
    ruleId: "assistant-review-feedback",
    reason: "A user-confirmed review comment requests another bounded work round.",
    candidateKind: "follow_up",
    targetProjectId: input.projectId,
    targetThreadId: thread.id,
    targetTicketId: input.ticketId,
  };
  const semanticDecision: SourceSemanticFilterAudit = {
    action: "LINK_THREAD",
    confidence: 1,
    rationale: "The user explicitly confirmed feedback tied to the delivered review candidate.",
    goal: `Address review feedback for ${input.itemId}`,
    suggestedReply: null,
    evaluator: "deterministic-feedback-confirmation",
  };
  const event: SourceInboxEvent = {
    id: eventId,
    sourceKind: "local_panel",
    sourceInstanceId: "assistant-review",
    externalEventId,
    externalThreadKey: threadKey,
    eventType: "assistant.review.feedback",
    dedupKey: `feedback-rework:${dedupKey}`,
    receivedAt: now,
    actor: { id: input.actor, displayName: input.actor },
    title: `Review feedback for ${input.itemId}`,
    body,
    metadata: {
      origin: "assistant-review-feedback",
      itemId: input.itemId,
      revision: input.revision,
      reviewSessionId: sessionId,
      noteIds,
    },
    payloadDigest: createHash("sha256").update(body).digest("hex"),
  };
  const ingested = store.ingestSourceInboxEvent(event);
  const routed = store.routeSourceEvent({
    event: ingested.event,
    projectId: input.projectId,
    requestText: body,
    action: "CREATE_FOLLOW_UP",
    programDecision,
    semanticDecision,
    threadId: thread.id,
    parentTicketId: input.ticketId,
    proposal: parent.proposal,
    trustedLocalFeedback: true,
  });
  const mapping = store.bindReworkTicket({
    parentTicketId: input.ticketId,
    reworkTicketId: routed.ticket.id,
    itemId: input.itemId,
    revision: input.revision,
  });
  const inputId = `IN-${eventId}`;
  const linked = store.appendWorkItemEvent({
    itemId: input.itemId,
    revision: input.revision,
    kind: "rework_linked",
    actor: input.actor,
    sourceKind: "feedback",
    sourceId: `rework:${dedupKey}`,
    payload: {
      parentTicketId: input.ticketId,
      reworkTicketId: routed.ticket.id,
      inputId,
      candidate: input.candidate,
      reviewSessionId: sessionId,
      noteIds,
      role: mapping.role,
      attempt: mapping.attempt,
    },
  });
  return {
    reworkTicketId: routed.ticket.id,
    inputId,
    duplicate: !routed.created && mapping.duplicate && linked.duplicate,
  };
}

export function submitFeedback(store: Store, input: FeedbackSubmitInput): FeedbackSubmitResult {
  try {
    return store.transaction(() => submitFeedbackWithinTransaction(store, input));
  } catch (error) {
    if (error instanceof CandidateChangedDuringSubmit) return fail("review_session_stale");
    throw error;
  }
}

function submitFeedbackWithinTransaction(store: Store, input: FeedbackSubmitInput): FeedbackSubmitResult {
    const item = store.getWorkItem(input.itemId);
    if (!item || item.projectId !== input.projectId) return fail("ticket_item_mismatch");
    const latest = store.latestWorkItemRevision(input.itemId);
    if (!latest || latest.revision !== input.revision) return fail("stale_revision");
    const mapping = store.db.prepare(
      "SELECT 1 FROM work_item_tickets WHERE ticket_id=? AND item_id=? AND revision=?",
    ).get(input.ticketId, input.itemId, input.revision);
    if (!mapping) return fail("ticket_item_mismatch");

    const resolved = resolveReviewSession(store, input);
    if (!resolved.session) return fail(resolved.reason);
    if (resolved.session.candidateKey !== input.candidate) return fail("expired_candidate");
    if (input.assertCandidateCurrent && !input.assertCandidateCurrent()) {
      return fail("review_session_stale");
    }

    let task;
    try { task = store.getTask(input.ticketId); } catch { return fail("ticket_item_mismatch"); }

    const validated = validateEntries(store, input, resolved.session.id);
    if (!validated.ok) return fail(validated.reason);
    const included = validated.included;
    const noteIds = included.map((entry) => entry.noteId).sort();
    const dedupKey = createHash("sha256")
      .update(JSON.stringify({
        schema: "pi-feedback-v2",
        itemId: input.itemId,
        revision: input.revision,
        ticketId: input.ticketId,
        sessionId: resolved.session.id,
        candidate: input.candidate,
        actor: input.actor,
        notes: included.map((entry) => ({
          noteId: entry.noteId, version: entry.version, source: entry.source, body: entry.body.trim(),
        })).sort((a, b) => a.noteId.localeCompare(b.noteId)),
      }))
      .digest("hex")
      .slice(0, 64);
    const body = buildFeedbackBody(included, input.candidate);
    if ((TERMINAL_TICKET_STATES as readonly string[]).includes(task.state)) {
      if (input.assertCandidateCurrent && !input.assertCandidateCurrent()) {
        return fail("review_session_stale");
      }
      const rework = createReworkTicket(
        store, input, resolved.session.id, body, dedupKey, noteIds,
      );
      if (!rework) return fail("ticket_terminal");
      const event = store.appendWorkItemEvent({
        itemId: input.itemId, revision: input.revision, kind: "feedback_submitted",
        actor: input.actor, sourceKind: "feedback", sourceId: `feedback:${dedupKey}`,
        payload: {
          ticketId: input.ticketId, candidate: input.candidate, reviewSessionId: resolved.session.id,
          noteIds, noteVersions: Object.fromEntries(included.map((entry) => [entry.noteId, entry.version])),
          inputId: rework.inputId, reworkTicketId: rework.reworkTicketId,
        },
      });
      if (input.assertCandidateCurrent && !input.assertCandidateCurrent()) {
        throw new CandidateChangedDuringSubmit();
      }
      return {
        ok: true,
        reason: null,
        inputId: rework.inputId,
        reworkTicketId: rework.reworkTicketId,
        duplicate: rework.duplicate && event.duplicate,
        noteIds,
      };
    }
    if (input.assertCandidateCurrent && !input.assertCandidateCurrent()) {
      return fail("review_session_stale");
    }
    const mailbox = store.receiveFollowUp({
      ticketId: input.ticketId, body, actor: input.actor, dedupKey,
      intent: "follow_up",
      sourceMetadata: {
        feedbackFor: input.itemId, revision: input.revision, candidate: input.candidate,
        reviewSessionId: resolved.session.id, noteIds,
      },
    });
    const event = store.appendWorkItemEvent({
      itemId: input.itemId, revision: input.revision, kind: "feedback_submitted",
      actor: input.actor, sourceKind: "feedback", sourceId: `feedback:${dedupKey}`,
      payload: {
        ticketId: input.ticketId, candidate: input.candidate, reviewSessionId: resolved.session.id,
        noteIds, noteVersions: Object.fromEntries(included.map((entry) => [entry.noteId, entry.version])),
        inputId: mailbox.id,
      },
    });
    if (input.assertCandidateCurrent && !input.assertCandidateCurrent()) {
      throw new CandidateChangedDuringSubmit();
    }
    return {
      ok: true, reason: null, inputId: mailbox.id, reworkTicketId: null,
      duplicate: event.duplicate, noteIds,
    };
}
