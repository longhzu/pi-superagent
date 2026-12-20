import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import type { TicketState } from "@superagent/contracts";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import {
  executeStopInFlight, finalizeStopInFlightExecution, type StopTicketAdapter,
} from "./stop-inflight.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-stop-inflight-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

function seedItemWithTickets(store: Store, source: LocalPanelSource, count: number, state: TicketState = "RUNNING") {
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${count}-${state}`, title: `t-${count}-${state}`, goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = source.submit({ projectId: "demo", requestText: `Request ${count}-${state}-${i} with enough length`, actor: "Administrator", eventId: `e-${count}-${state}-${i}` });
    store.updateTask(t.ticketId, { state });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
      .run(reg.item.id, revision.revision, t.ticketId);
    ids.push(t.ticketId);
  }
  return { itemId: reg.item.id, revision: revision.revision, ids };
}

describe("execute stop in flight (P1-009)", () => {
  it("touches exactly the confirmed set, one success and one failure", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 2);
    const called: string[] = [];
    const adapter: StopTicketAdapter = async (ticketId) => {
      called.push(ticketId);
      if (called.length === 1) {
        store.updateTask(ticketId, { state: "CANCELLED" });
        return { ticketId, result: "stopped", note: null };
      }
      return { ticketId, result: "failed", note: "worker error" };
    };
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    const outcomes = await executeStopInFlight(store, confirmation, "Administrator", adapter);
    assert.deepEqual([...called].sort(), [...ids].sort(), "the call set equals the confirmed set");
    assert.equal(outcomes[0]!.result, "stopped");
    assert.equal(outcomes[1]!.result, "failed", "one failure does not abort the other");
    assert.equal(outcomes.length, 2);
  });

  it("a worker that does not respond is not reported as stopped", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 1);
    const adapter: StopTicketAdapter = async (ticketId) => ({ ticketId, result: "unknown", note: "timeout" });
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    const outcomes = await executeStopInFlight(store, confirmation, "Administrator", adapter);
    assert.equal(outcomes[0]!.result, "unknown", "a timeout is never stopped");
  });

  it("an already-terminal Ticket is reported, never faked as stopped", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 1, "DELIVERED");
    const adapter: StopTicketAdapter = async (ticketId) => ({ ticketId, result: "stopped", note: null });
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    const outcomes = await executeStopInFlight(store, confirmation, "Administrator", adapter);
    assert.equal(outcomes[0]!.result, "unknown", "a delivered Ticket is not stopped again");
    assert.equal(outcomes[0]!.note, "already_delivered");
  });

  it("an over-reaching actor stops nothing", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 2);
    const called: string[] = [];
    const adapter: StopTicketAdapter = async (ticketId) => { called.push(ticketId); return { ticketId, result: "stopped", note: null }; };
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    const outcomes = await executeStopInFlight(store, confirmation, "someone-else", adapter);
    assert.equal(called.length, 0, "the adapter is never reached for another actor");
    assert.ok(outcomes.every((o) => o.result === "failed"));
  });

  it("records a receipt per Ticket and a replay reuses the command", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 2);
    let calls = 0;
    const adapter: StopTicketAdapter = async (ticketId) => {
      calls += 1;
      store.updateTask(ticketId, { state: "CANCELLED" });
      return { ticketId, result: "stopped", note: null };
    };
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    await executeStopInFlight(store, confirmation, "Administrator", adapter);
    const afterFirst = store.listWorkItemEvents({ itemId, kind: "ticket_stop_receipt" }).length;
    await executeStopInFlight(store, confirmation, "Administrator", adapter);
    const afterSecond = store.listWorkItemEvents({ itemId, kind: "ticket_stop_receipt" }).length;
    assert.equal(calls, 2, "the external stop path is called exactly once per confirmed Ticket");
    assert.equal(afterFirst, afterSecond, "a replay appends nothing new");
    for (const ticketId of ids) {
      assert.equal(store.latestStopReceiptForConfirmation(confirmation.id, ticketId)?.result, "stopped");
    }
  });

  it("does not trust an adapter that says stopped without moving the Ticket", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 1);
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    const outcomes = await executeStopInFlight(
      store, confirmation, "Administrator",
      async (ticketId) => ({ ticketId, result: "stopped", note: "claimed by adapter" }),
    );
    assert.equal(outcomes[0]!.result, "processing", "only a persisted CANCELLED state proves stopped");
    assert.equal(store.getTask(ids[0]!).state, "RUNNING");
  });

  it("reports the actual remaining count and only claims all stopped after every receipt is stopped", async () => {
    const { store, source } = fixture();
    const { itemId, revision, ids } = seedItemWithTickets(store, source, 2);
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ids, confirmToken: "x", actor: "Administrator",
    });
    const execution = {
      ok: true, stillRunning: 2, fullyCancelled: false, cancelledSteps: 0, reason: null,
    };
    store.updateTask(ids[0]!, { state: "CANCELLED" });
    const partial = finalizeStopInFlightExecution(store, confirmation, execution, [
      { ticketId: ids[0]!, result: "stopped", note: null },
      { ticketId: ids[1]!, result: "failed", note: "worker error" },
    ]);
    assert.equal(partial.stillRunning, 1);
    assert.equal(partial.fullyCancelled, false, "one failed receipt keeps the item from being fully cancelled");

    store.updateTask(ids[1]!, { state: "CANCELLED" });
    const complete = finalizeStopInFlightExecution(store, confirmation, execution, [
      { ticketId: ids[0]!, result: "stopped", note: null },
      { ticketId: ids[1]!, result: "stopped", note: null },
    ]);
    assert.equal(complete.stillRunning, 0);
    assert.equal(complete.fullyCancelled, true);
  });
});
