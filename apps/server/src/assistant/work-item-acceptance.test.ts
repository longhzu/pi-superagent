import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { readOverallAcceptanceGap, readTicketAcceptance } from "./work-item-acceptance.js";

// P0-030: authoritative acceptance facts, normalized without a second scorer.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; ticketId: string; itemId: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-acceptance-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const source = new LocalPanelSource(store);
  const submitted = source.submit({
    projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator",
    eventId: "acc-1",
  });
  const item = store.listWorkItemsByProject("demo")[0]!;
  return { store, ticketId: submitted.ticketId, itemId: item.id };
}

function markDelivered(
  store: Store, ticketId: string, itemId: string, head: string, tree: string, occurredAt?: string,
): void {
  store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
  store.recordEvidence({
    id: randomUUID(), ticketId, kind: "verification_log", path: "verification.log",
    sha256: "a".repeat(64), finalHead: head, finalTree: tree, checkRunId: null, valid: true,
    createdAt: new Date().toISOString(),
  });
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId, finalHead: head, finalTree: tree,
    checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
  });
  store.recordDeliveryFact({
    ticketId, kind: "delivered", finalHead: head, finalTree: tree,
    sourceId: `delivery:${ticketId}:${head}:${tree}`, ...(occurredAt ? { occurredAt } : {}),
  });
  void itemId;
}

describe("authoritative acceptance facts (P0-030)", () => {
  it("reads a valid delivery with safe references and a stored date", () => {
    const { store, ticketId, itemId } = fixture();
    const head = "a".repeat(40);
    const tree = "b".repeat(40);
    markDelivered(store, ticketId, itemId, head, tree);
    const fact = readTicketAcceptance(store, ticketId);
    assert.equal(fact.verdict, "valid");
    assert.equal(fact.finalHead, head);
    assert.equal(fact.finalTree, tree);
    assert.equal(fact.itemId, itemId);
    assert.ok(fact.deliveredAt, "the delivery date comes from the stored fact");
    assert.deepEqual(fact.reasons, []);
  });

  it("a withdrawn delivery is invalidated and keeps its history", () => {
    const { store, ticketId, itemId } = fixture();
    const head = "a".repeat(40);
    const tree = "b".repeat(40);
    markDelivered(store, ticketId, itemId, head, tree);
    // Withdraw: invalidate stored evidence and record the authoritative fact.
    store.invalidateEvidence(ticketId);
    store.recordDeliveryFact({ ticketId, kind: "delivery_invalidated", finalHead: head, finalTree: tree, sourceId: `delivery:${ticketId}:${head}:${tree}:invalidated` });
    const fact = readTicketAcceptance(store, ticketId);
    assert.equal(fact.verdict, "invalidated");
    assert.equal(fact.finalHead, head);
    assert.ok(fact.invalidatedAt);
    // The earlier delivered fact remains visible in history.
    assert.ok(store.listWorkItemEvents({ itemId }).some((e) => e.kind === "delivered"));
  });

  it("reads the latest delivery fact even after more than 100 item events", () => {
    const { store, ticketId, itemId } = fixture();
    markDelivered(store, ticketId, itemId, "a".repeat(40), "b".repeat(40));
    for (let index = 0; index < 120; index += 1) {
      store.appendWorkItemEvent({
        itemId, revision: 1, kind: "diagnostic_progress", actor: "system",
        sourceKind: "test", sourceId: `filler-${index}`,
      });
    }
    store.invalidateEvidence(ticketId);
    store.recordDeliveryFact({
      ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: "delivery:late-invalidation",
    });
    assert.equal(readTicketAcceptance(store, ticketId).verdict, "invalidated");
  });

  it("re-acceptance counts only through the new valid fact", () => {
    const { store, ticketId, itemId } = fixture();
    const head = "a".repeat(40);
    const tree = "b".repeat(40);
    markDelivered(store, ticketId, itemId, head, tree);
    store.invalidateEvidence(ticketId);
    store.recordDeliveryFact({ ticketId, kind: "delivery_invalidated", finalHead: head, finalTree: tree, sourceId: `delivery:${ticketId}:${head}:${tree}:invalidated` });
    // Re-accept with a new candidate identity.
    const head2 = "c".repeat(40);
    const tree2 = "d".repeat(40);
    const nextDay = "2026-12-17T07:00:00.000Z";
    markDelivered(store, ticketId, itemId, head2, tree2, nextDay);
    // The latest invalidation still stands until a newer delivered fact supersedes it: the
    // implementation reads the LAST invalidation, so a fresh delivery after it must win.
    const newerDelivered = store.listWorkItemEvents({ itemId, kind: "delivered" }).pop()!;
    assert.ok(newerDelivered.payload?.finalHead === head2);
    // Re-read: the invalidation event is older than the new delivery, so verdict follows the
    // latest fact kind by seq.
    const facts = store.listWorkItemEvents({ itemId }).filter((e) => e.kind === "delivered" || e.kind === "delivery_invalidated");
    const last = facts[facts.length - 1]!;
    assert.equal(last.kind, "delivered", "the newest authoritative fact is the delivery");
    const fact = readTicketAcceptance(store, ticketId);
    assert.equal(fact.verdict, "valid");
    assert.equal(fact.deliveredAt, nextDay, "re-acceptance uses the latest delivery, not the withdrawn one");
  });

  it("a DELIVERED ticket without valid evidence is unverified, strict", () => {
    const { store, ticketId, itemId } = fixture();
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    const fact = readTicketAcceptance(store, ticketId);
    assert.equal(fact.verdict, "unverified");
    assert.ok(fact.reasons.length > 0);
    assert.equal(fact.finalHead, null);
  });

  it("a report that mismatches valid evidence is unverified", () => {
    const { store, ticketId, itemId } = fixture();
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: randomUUID(), ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
      finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true,
      createdAt: new Date().toISOString(),
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId, finalHead: "c".repeat(40), finalTree: "d".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    const fact = readTicketAcceptance(store, ticketId);
    assert.equal(fact.verdict, "unverified");
    assert.ok(fact.reasons.some((r) => r.includes("does not match")));
  });

  it("a non-PASS review report is never accepted even when evidence matches", () => {
    const { store, ticketId } = fixture();
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: randomUUID(), ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
      finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true,
      createdAt: new Date().toISOString(),
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "FAIL", acceptance: [{ id: "A1", status: "FAIL", reason: "not yet" }], issues: [],
    });
    const fact = readTicketAcceptance(store, ticketId);
    assert.equal(fact.verdict, "unverified");
    assert.ok(fact.reasons.some((reason) => reason.includes("overall result")));
  });

  it("a delivery fact for a different candidate identity is unverified", () => {
    const { store, ticketId } = fixture();
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: randomUUID(), ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
      finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true,
      createdAt: new Date().toISOString(),
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    store.recordDeliveryFact({
      ticketId, kind: "delivered", finalHead: "c".repeat(40), finalTree: "d".repeat(40),
      sourceId: `delivery:${ticketId}:mismatch`,
    });
    const fact = readTicketAcceptance(store, ticketId);
    assert.equal(fact.verdict, "unverified");
    assert.ok(fact.reasons.some((reason) => reason.includes("does not match")));
  });

  it("never guesses dates from tasks.updated_at", () => {
    const { store, ticketId, itemId } = fixture();
    markDelivered(store, ticketId, itemId, "a".repeat(40), "b".repeat(40));
    const fact = readTicketAcceptance(store, ticketId);
    // The delivered date equals the stored event time, not the task row's updated_at.
    const event = store.listWorkItemEvents({ itemId, kind: "delivered" })[0]!;
    assert.equal(fact.deliveredAt, event.occurredAt);
  });

  it("reports the overall-acceptance gap honestly", () => {
    const { store, ticketId, itemId } = fixture();
    markDelivered(store, ticketId, itemId, "a".repeat(40), "b".repeat(40));
    const gap = readOverallAcceptanceGap(store, itemId, [ticketId]);
    assert.equal(gap.awaitingOverallAcceptance, true);
    assert.ok(gap.reasons.length > 0);
    // With an overall acceptance record the gap closes.
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "overall_acceptance_passed", actor: "system", sourceKind: "overall", sourceId: "overall:1" });
    assert.equal(readOverallAcceptanceGap(store, itemId, [ticketId]).awaitingOverallAcceptance, false);
  });

  it("an unknown ticket is unverified, not an error", () => {
    const { store } = fixture();
    const fact = readTicketAcceptance(store, "T-missing");
    assert.equal(fact.verdict, "unverified");
  });
});
