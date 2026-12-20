import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { executeStopInFlight, retryStopInFlight, type StopTicketAdapter } from "./stop-inflight.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-stop-receipt-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

function seedItemWithTickets(store: Store, source: LocalPanelSource, count: number) {
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${count}-${Math.random()}`, title: `t-${count}`, goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = source.submit({ projectId: "demo", requestText: `Request ${count}-${i} with enough length`, actor: "Administrator", eventId: `e-${count}-${i}-${Math.random()}` });
    store.updateTask(t.ticketId, { state: "RUNNING" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
      .run(reg.item.id, revision.revision, t.ticketId);
    ids.push(t.ticketId);
  }
  return { itemId: reg.item.id, revision: revision.revision, ids };
}

describe("stop receipts and retry (P1-010)", () => {
  it("records one append-only receipt per confirmed Ticket", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 2);
    const adapter: StopTicketAdapter = async (ticketId) => {
      store.updateTask(ticketId, { state: "CANCELLED" });
      return { ticketId, result: "stopped", note: null };
    };
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    await executeStopInFlight(store, confirmation, "Administrator", adapter);
    const receipts = store.listStopReceipts(confirmation.id);
    assert.equal(new Set(receipts.map((r) => r.ticketId)).size, 2, "every confirmed Ticket has history");
    for (const ticketId of ids) {
      assert.equal(store.latestStopReceiptForConfirmation(confirmation.id, ticketId)?.result, "stopped");
      assert.ok(receipts.some((r) => r.ticketId === ticketId && r.result === "processing"),
        "the durable processing receipt precedes the external attempt");
    }
  });

  it("a later state never overwrites the receipt history", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 1);
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    store.recordStopReceipt({ ticketId: ids[0]!, itemId, revision, confirmationId: confirmation.id, result: "unknown", note: "timeout" });
    store.recordStopReceipt({ ticketId: ids[0]!, itemId, revision, confirmationId: confirmation.id, result: "stopped", note: null });
    const receipts = store.listStopReceipts(confirmation.id);
    assert.equal(receipts.length, 2, "both receipts are kept, neither overwrites");
    assert.equal(store.latestStopReceipt(ids[0]!)!.result, "stopped", "the latest receipt reflects the newest state");
  });

  it("retries only unknown/failed Tickets that are still in flight", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 3);
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    // First pass: one stopped, one failed, one unknown.
    store.recordStopReceipt({ ticketId: ids[0]!, itemId, revision, confirmationId: confirmation.id, result: "stopped" });
    store.recordStopReceipt({ ticketId: ids[1]!, itemId, revision, confirmationId: confirmation.id, result: "failed", note: "worker error" });
    store.recordStopReceipt({ ticketId: ids[2]!, itemId, revision, confirmationId: confirmation.id, result: "unknown", note: "timeout" });
    const retryable = store.retryableStopTickets(confirmation.id);
    assert.deepEqual([...retryable].sort(), [ids[1]!, ids[2]!].sort(), "only failed and unknown are retryable");
    // The stopped Ticket is not retried.
    const called: string[] = [];
    const adapter: StopTicketAdapter = async (ticketId) => {
      called.push(ticketId);
      store.updateTask(ticketId, { state: "CANCELLED" });
      return { ticketId, result: "stopped", note: null };
    };
    const outcomes = await retryStopInFlight(store, confirmation, "Administrator", adapter);
    assert.deepEqual([...called].sort(), [ids[1]!, ids[2]!].sort(), "the retry set equals the retryable set");
    assert.ok(outcomes.every((o) => o.result === "stopped"));
  });

  it("a terminal Ticket is never retried even with a failed receipt", async () => {
    const { store, source } = fixture();
    const reg = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: `k-term-${Math.random()}`, title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const revision = store.latestWorkItemRevision(reg.item.id)!;
    const t = source.submit({ projectId: "demo", requestText: "A terminal request with enough length", actor: "Administrator", eventId: `e-term-${Math.random()}` });
    store.updateTask(t.ticketId, { state: "DELIVERED" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
      .run(reg.item.id, revision.revision, t.ticketId);
    const confirmation = store.confirmStop({
      itemId: reg.item.id, revision: revision.revision, mode: "stopIncludingInFlight", ticketIds: [t.ticketId], confirmToken: "x", actor: "Administrator",
    });
    store.recordStopReceipt({ ticketId: t.ticketId, itemId: reg.item.id, revision: revision.revision, confirmationId: confirmation.id, result: "failed" });
    assert.deepEqual(store.retryableStopTickets(confirmation.id), [], "a delivered Ticket is not retried");
  });

  it("a replay of an unchanged set performs no new side effect for stopped Tickets", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 1);
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    let calls = 0;
    const adapter: StopTicketAdapter = async (ticketId) => {
      calls += 1;
      store.updateTask(ticketId, { state: "CANCELLED" });
      return { ticketId, result: "stopped", note: null };
    };
    await executeStopInFlight(store, confirmation, "Administrator", adapter);
    const afterFirst = store.listStopReceipts(confirmation.id).length;
    // A replay retries nothing because the only Ticket is already stopped.
    const retryCalled: string[] = [];
    await retryStopInFlight(store, confirmation, "Administrator", async (ticketId) => { retryCalled.push(ticketId); return { ticketId, result: "stopped", note: null }; });
    assert.equal(calls, 1);
    assert.equal(retryCalled.length, 0, "a stopped Ticket is not retried");
    assert.equal(store.listStopReceipts(confirmation.id).length, afterFirst);
  });
});
