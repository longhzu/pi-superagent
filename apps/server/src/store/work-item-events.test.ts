import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

// P0-017: unified work-item event append with source idempotency and monotonic seq.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; itemId: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-events-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const { item } = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: "key-1",
    title: "Prevent duplicate orders", goal: "Only fix duplicates.", acceptance: [],
  });
  return { store, itemId: item.id };
}

describe("work-item events (P0-017)", () => {
  it("appends with a monotonic seq and reads back in stable order", () => {
    const { store, itemId } = fixture();
    const first = store.appendWorkItemEvent({ itemId, revision: 1, kind: "created", sourceKind: "test", sourceId: "e1" });
    const second = store.appendWorkItemEvent({ itemId, revision: 1, kind: "note", sourceKind: "test", sourceId: "e2" });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, false);
    assert.ok(second.seq > first.seq);
    const events = store.listWorkItemEvents({ itemId });
    assert.deepEqual(events.map((e) => e.seq), [first.seq, second.seq]);
    assert.equal(events[0]!.kind, "created");
  });

  it("a replay of the same source writes exactly once", () => {
    const { store, itemId } = fixture();
    const first = store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d1", actor: "Administrator" });
    const replay = store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d1", actor: "Administrator" });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.seq, first.seq);
    assert.equal(store.listWorkItemEvents({ itemId }).length, 1);
  });

  it("two real decisions from different source ids are never swallowed", () => {
    const { store, itemId } = fixture();
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d1" });
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d2" });
    assert.equal(store.listWorkItemEvents({ itemId }).length, 2);
  });

  it("same kind from different sources coexists; same source different kind coexists", () => {
    const { store, itemId } = fixture();
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d1" });
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "chat", sourceId: "d1" });
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "denied", sourceKind: "decision", sourceId: "d1" });
    assert.equal(store.listWorkItemEvents({ itemId }).length, 3);
  });

  it("rejects unknown items, oversized payloads and malformed events", () => {
    const { store, itemId } = fixture();
    assert.throws(() => store.appendWorkItemEvent({ itemId: "W-missing", revision: 1, kind: "created", sourceKind: "test", sourceId: "e1" }), /not found/);
    assert.throws(() => store.appendWorkItemEvent({ itemId, revision: 1, kind: "x".repeat(101), sourceKind: "test", sourceId: "e1" }), /kind/);
    assert.throws(() => store.appendWorkItemEvent({ itemId, revision: 1, kind: "created", sourceKind: "", sourceId: "e1" }), /source/);
    assert.throws(() => store.appendWorkItemEvent({ itemId, revision: 1, kind: "created", sourceKind: "test", sourceId: "e1", payload: { big: "x".repeat(4001) } }), /payload/);
    assert.equal(store.listWorkItemEvents({ itemId }).length, 0, "rejections leave no events");
  });

  it("payload keeps structured facts only and round-trips", () => {
    const { store, itemId } = fixture();
    store.appendWorkItemEvent({
      itemId, revision: 1, kind: "delivered", sourceKind: "delivery", sourceId: "T-1",
      actor: "system", payload: { ticketId: "T-1", finalHead: "a".repeat(40), valid: true },
    });
    const [event] = store.listWorkItemEvents({ itemId });
    assert.deepEqual(event!.payload, { ticketId: "T-1", finalHead: "a".repeat(40), valid: true });
  });

  it("filters by actor, kind and afterSeq", () => {
    const { store, itemId } = fixture();
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "created", sourceKind: "test", sourceId: "e1" });
    const second = store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d1", actor: "Administrator" });
    store.appendWorkItemEvent({ itemId, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d2", actor: "someone" });
    assert.equal(store.listWorkItemEvents({ itemId, actor: "Administrator" }).length, 1);
    assert.equal(store.listWorkItemEvents({ itemId, kind: "approved" }).length, 2);
    assert.deepEqual(store.listWorkItemEvents({ itemId, afterSeq: second.seq }).map((e) => e.sourceId), ["d2"]);
  });

  it("a rolled-back business transaction leaves no phantom event", () => {
    const { store, itemId } = fixture();
    assert.throws(() => store.transaction(() => {
      store.appendWorkItemEvent({ itemId, revision: 1, kind: "created", sourceKind: "test", sourceId: "phantom" });
      throw new Error("boom");
    }), /boom/);
    assert.equal(store.listWorkItemEvents({ itemId }).length, 0);
  });

  it("an actionable fact and its panel outbox either commit or roll back together", () => {
    const { store, itemId } = fixture();
    store.db.prepare("UPDATE work_items SET owner_actor='Administrator' WHERE id=?").run(itemId);
    assert.throws(() => store.transaction(() => {
      store.appendWorkItemEvent({
        itemId, revision: 1, kind: "overall_acceptance_passed", sourceKind: "overall_acceptance",
        sourceId: "rollback-map", payload: { freezeId: "OAF-test" },
      });
      throw new Error("rollback both");
    }), /rollback both/);
    assert.equal(store.listWorkItemEvents({ itemId }).length, 0);
    assert.equal(store.listNotificationOutbox().length, 0);

    store.appendWorkItemEvent({
      itemId, revision: 1, kind: "overall_acceptance_passed", sourceKind: "overall_acceptance",
      sourceId: "commit-map", payload: { freezeId: "OAF-test" },
    });
    assert.equal(store.listWorkItemEvents({ itemId }).length, 1);
    assert.equal(store.listNotificationOutbox("QUEUED").length, 1);
  });
});
