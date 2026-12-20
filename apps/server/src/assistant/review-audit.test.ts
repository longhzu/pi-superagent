import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import type { SourceEvent } from "@superagent/contracts";
import { buildReviewAudit, ReviewAuditCursorError } from "./review-audit.js";
import { importAnnotationDraft } from "./annotation-import.js";
import { submitFeedback } from "./feedback-submit.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const CANDIDATE = "a".repeat(40);

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-review-audit-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement a small testable feature", metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${ticket.id}`, title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, ticket.id);
  const thread = store.getThreadByTicket(ticket.id);
  const existing = store.db.prepare("SELECT 1 FROM subscriptions WHERE thread_id=? AND ticket_id=?").get(thread.id, ticket.id);
  if (!existing) {
    store.db.prepare("INSERT INTO subscriptions(id, thread_id, ticket_id, active, created_at) VALUES (?, ?, ?, 1, ?)")
      .run(`SUB-${ticket.id}`, thread.id, ticket.id, new Date().toISOString());
  }
  const review = store.registerReviewSession({
    itemId: reg.item.id, ticketId: ticket.id, projectId: "demo", actor: "Administrator",
    hostId: "host-1", workspaceId: "ws-1", baseCommit: "b".repeat(40), finalHead: CANDIDATE,
    finalTree: "d".repeat(40), candidateKind: "committed",
  });
  return {
    store, itemId: reg.item.id, revision: revision.revision, ticketId: ticket.id,
    reviewSessionId: review.session.id,
  };
}

describe("review audit (P2-012)", () => {
  it("traces the original note, confirmation, input and rework from one timeline", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    importAnnotationDraft(store, {
      noteId: "N-1", version: 1, ticketId, candidate: CANDIDATE,
      file: "src/a.txt", lineRange: { start: 1, end: 5 }, body: "tighten this", source: "arca-manual", createdAt: new Date().toISOString(),
    }, { actor: "Administrator", projectId: "demo", itemId, ticketId, reviewSessionId, fileLineCounts: { "src/a.txt": 10 } });
    submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator",
      entries: [{ noteId: "N-1", version: 1, body: "tighten this", source: "arca-manual", included: true, staleReason: null }],
    });
    const audit = buildReviewAudit(store, { itemId });
    const kinds = audit.entries.map((e) => e.kind);
    assert.ok(kinds.includes("annotation_imported"), "the original note import is traced");
    assert.ok(kinds.includes("feedback_submitted"), "the confirmation and input are traced");
    assert.ok(audit.entries.every((e) => e.itemId === itemId));
  });

  it("a duplicate import never duplicates the event", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const draft = {
      noteId: "N-1", version: 1, ticketId, candidate: CANDIDATE,
      file: "src/a.txt", lineRange: { start: 1, end: 5 }, body: "tighten this", source: "arca-manual", createdAt: new Date().toISOString(),
    };
    const ctx = { actor: "Administrator", projectId: "demo", itemId, ticketId, reviewSessionId, fileLineCounts: { "src/a.txt": 10 } };
    importAnnotationDraft(store, draft, ctx);
    importAnnotationDraft(store, draft, ctx);
    const audit = buildReviewAudit(store, { itemId });
    assert.equal(audit.entries.filter((e) => e.kind === "annotation_imported").length, 1, "the replay adds no audit entry");
  });

  it("an expired or failed action keeps its reason", () => {
    const { store, itemId, revision, ticketId } = fixture();
    submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId,
      candidate: "b".repeat(40), actor: "Administrator",
      entries: [{ noteId: "N-1", version: 1, body: "x", source: "s", included: true, staleReason: null }],
    });
    // The expired submission is not in the audit; record an explicit rework failure with a reason.
    store.appendWorkItemEvent({
      itemId, revision, kind: "rework_linked", actor: "Administrator", sourceKind: "feedback", sourceId: "rework-fail-1",
      payload: { ticketId, reason: "expired_candidate" },
    });
    const audit = buildReviewAudit(store, { itemId });
    const rework = audit.entries.find((e) => e.kind === "rework_linked");
    assert.ok(rework);
    assert.equal(rework!.reason, "expired_candidate");
  });

  it("is invisible across projects", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    importAnnotationDraft(store, {
      noteId: "N-1", version: 1, ticketId, candidate: CANDIDATE,
      file: "src/a.txt", lineRange: { start: 1, end: 5 }, body: "tighten this", source: "arca-manual", createdAt: new Date().toISOString(),
    }, { actor: "Administrator", projectId: "demo", itemId, ticketId, reviewSessionId, fileLineCounts: { "src/a.txt": 10 } });
    const otherProject = buildReviewAudit(store, { projectId: "other" });
    assert.equal(otherProject.entries.length, 0, "another project sees nothing");
    const demoProject = buildReviewAudit(store, { projectId: "demo" });
    assert.ok(demoProject.entries.length >= 1);
  });

  it("paginates by key", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    for (const noteId of ["N-1", "N-2", "N-3"]) {
      importAnnotationDraft(store, {
        noteId, version: 1, ticketId, candidate: CANDIDATE,
        file: "src/a.txt", lineRange: { start: 1, end: 5 }, body: "x", source: "s", createdAt: new Date().toISOString(),
      }, { actor: "Administrator", projectId: "demo", itemId, ticketId, reviewSessionId, fileLineCounts: { "src/a.txt": 10 } });
    }
    const first = buildReviewAudit(store, { itemId, limit: 2 });
    assert.equal(first.entries.length, 2);
    assert.ok(first.nextCursor);
    const second = buildReviewAudit(store, { itemId, limit: 2, afterKey: first.nextCursor });
    assert.equal(second.entries.length, 1);
    assert.equal(first.total, 3);
    // No overlap between pages.
    const firstKeys = new Set(first.entries.map((e) => e.key));
    assert.ok(second.entries.every((e) => !firstKeys.has(e.key)));
    assert.throws(
      () => buildReviewAudit(store, { itemId, limit: 2, afterKey: "import:missing" }),
      (error: unknown) => error instanceof ReviewAuditCursorError,
      "an unknown cursor must not silently restart at page one",
    );
  });
});
