import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import type { AnnotationDraft, SourceEvent } from "@superagent/contracts";
import { importAnnotationDraft, type ImportContext } from "./annotation-import.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-annotation-import-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "review this change", metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, ticket.id);
  const review = store.registerReviewSession({
    itemId: reg.item.id, ticketId: ticket.id, projectId: "demo", actor: "Administrator",
    hostId: "host-1", workspaceId: "ws-1", baseCommit: "b".repeat(40),
    finalHead: CANDIDATE, finalTree: "c".repeat(40), candidateKind: "committed",
  });
  return { store, itemId: reg.item.id, ticketId: ticket.id, reviewSessionId: review.session.id };
}

const CANDIDATE = "a".repeat(40);
const draft = (): AnnotationDraft => ({
  noteId: "N-1", version: 1, ticketId: "T-1", candidate: CANDIDATE,
  file: "src/a.txt", lineRange: { start: 1, end: 5 }, body: "Please tighten this check.",
  source: "arca-manual", createdAt: "2026-12-19T00:00:00.000Z",
});
const context = (itemId: string, ticketId: string, reviewSessionId: string): ImportContext => ({
  actor: "Administrator", projectId: "demo", itemId, ticketId, reviewSessionId,
  fileLineCounts: { "src/a.txt": 10 },
});

describe("annotation import (P2-008)", () => {
  it("imports a valid draft once", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const result = importAnnotationDraft(store, { ...draft(), ticketId }, context(itemId, ticketId, reviewSessionId));
    assert.equal(result.ok, true);
    assert.equal(result.duplicate, false);
    assert.equal(store.listAnnotationImports("N-1", CANDIDATE).length, 1);
  });

  it("a replayed note adds no row", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const ctx = context(itemId, ticketId, reviewSessionId);
    const input = { ...draft(), ticketId };
    importAnnotationDraft(store, input, ctx);
    const replay = importAnnotationDraft(store, input, ctx);
    assert.equal(replay.duplicate, true);
    assert.equal(store.listAnnotationImports("N-1", CANDIDATE).length, 1, "the replay adds no row");
  });

  it("an edited body under the same note id is a new version and never overwrites", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const ctx = context(itemId, ticketId, reviewSessionId);
    importAnnotationDraft(store, { ...draft(), ticketId }, ctx);
    const edited = importAnnotationDraft(store, { ...draft(), ticketId, body: "Different wording.", version: 2 }, ctx);
    assert.equal(edited.duplicate, false);
    const rows = store.listAnnotationImports("N-1", CANDIDATE);
    assert.equal(rows.length, 2, "both versions are kept");
    assert.equal(rows.some((r) => r.version === 1 && r.body === "Please tighten this check."), true);
  });

  it("rejects a ticket mismatch", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const result = importAnnotationDraft(store, { ...draft(), ticketId: "T-other" },
      context(itemId, ticketId, reviewSessionId));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "ticket_mismatch");
  });

  it("rejects a stale candidate", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const result = importAnnotationDraft(store, { ...draft(), ticketId, candidate: "b".repeat(40) },
      context(itemId, ticketId, reviewSessionId));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "stale_candidate");
  });

  it("rejects an invalid draft (absolute path, traversal, out of range)", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const ctx = context(itemId, ticketId, reviewSessionId);
    assert.equal(importAnnotationDraft(store, { ...draft(), ticketId, file: "C:\\repo\\src\\a.txt" }, ctx).ok, false);
    assert.equal(importAnnotationDraft(store, { ...draft(), ticketId, file: "src/../src/a.txt" }, ctx).ok, false);
    assert.equal(importAnnotationDraft(store, { ...draft(), ticketId, lineRange: { start: 1, end: 99 } }, ctx).ok, false);
    assert.equal(store.listAnnotationImports("N-1", CANDIDATE).length, 0, "nothing was persisted");
  });

  it("confirmation is idempotent and a confirmed row is never overwritten", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const result = importAnnotationDraft(store, { ...draft(), ticketId }, context(itemId, ticketId, reviewSessionId));
    assert.equal(store.confirmAnnotationImport(result.id!), true);
    assert.equal(store.confirmAnnotationImport(result.id!), false, "a second confirmation is a no-op");
    assert.equal(store.listAnnotationImports("N-1", CANDIDATE)[0]!.confirmed, 1);
  });

  it("binds imports to the authoritative current review session", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const ctx = context(itemId, ticketId, reviewSessionId);
    store.registerReviewSession({
      itemId, ticketId, projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: "b".repeat(40),
      finalHead: "d".repeat(40), finalTree: "e".repeat(40), candidateKind: "committed",
    });
    const stale = importAnnotationDraft(store, { ...draft(), ticketId }, ctx);
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "review_session_stale");
  });

  it("rolls back the imported row if the workspace changes during the transaction", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    let checks = 0;
    const result = importAnnotationDraft(store, { ...draft(), ticketId }, {
      ...context(itemId, ticketId, reviewSessionId),
      assertCandidateCurrent: () => ++checks !== 3,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "review_session_stale");
    assert.equal(checks, 3, "the guard runs before validation, before insert and after insert");
    assert.equal(store.listAnnotationImports("N-1", CANDIDATE).length, 0);
  });

  it("refuses conflicting changes at an already imported note version", () => {
    const { store, itemId, ticketId, reviewSessionId } = fixture();
    const ctx = context(itemId, ticketId, reviewSessionId);
    importAnnotationDraft(store, { ...draft(), ticketId }, ctx);
    const conflict = importAnnotationDraft(store, { ...draft(), ticketId, body: "Conflicting wording." }, ctx);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, "version_conflict");
  });
});
