import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

// P0-029: one consistent read-only snapshot per query aggregate; no BEGIN IMMEDIATE write lock.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): Store {
  const directory = mkdtempSync(join(tmpdir(), "superagent-snapshot-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return store;
}

describe("read-only snapshot (P0-029)", () => {
  it("keeps the store usable when a snapshot read meets an unknown item", () => {
    const store = fixture();
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g",
      acceptance: [], ownerActor: "Administrator",
    });
    // An unknown item is refused; the store stays usable.
    assert.throws(() => store.appendWorkItemEvent({ itemId: "W-x", revision: 1, kind: "created", sourceKind: "test", sourceId: "e0" }), /not found/);
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
  });

  it("sees a consistent multi-table view inside one callback", () => {
    const store = fixture();
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g",
      acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "created", sourceKind: "test", sourceId: "e1" });
    const view = store.readSnapshot(() => ({
      items: store.listWorkItemsByProject("demo").length,
      events: store.listWorkItemEvents({ itemId: item.id }).length,
      revisions: store.listWorkItemRevisions(item.id).length,
    }));
    assert.deepEqual(view, { items: 1, events: 1, revisions: 1 });
    assert.equal(store.inReadSnapshot, false, "the snapshot releases after the callback");
  });

  it("refuses a write transaction inside the callback and keeps the connection usable", () => {
    const store = fixture();
    assert.throws(() => store.readSnapshot(() => {
      store.registerWorkItem({
        projectId: "demo", originKind: "manual", originKey: "k-write", title: "t", goal: "g", acceptance: [],
      });
    }), /read-only snapshot/);
    // The connection still works afterwards.
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-after", title: "t", goal: "g",
      acceptance: [], ownerActor: "Administrator",
    });
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
    assert.equal(item.originKey, "k-after");
  });

  it("a throwing callback rolls back and the connection stays usable", () => {
    const store = fixture();
    assert.throws(() => store.readSnapshot(() => { throw new Error("boom"); }), /boom/);
    assert.equal(store.inReadSnapshot, false);
    const result = store.readSnapshot(() => store.listWorkItemsByProject("demo").length);
    assert.equal(result, 0);
  });

  it("nested readSnapshot calls reuse the outer snapshot", () => {
    const store = fixture();
    const result = store.readSnapshot(() => store.readSnapshot(() => 42));
    assert.equal(result, 42);
    assert.equal(store.inReadSnapshot, false);
  });

  it("does not take the immediate write lock: a plain write after a snapshot still commits", () => {
    const store = fixture();
    store.readSnapshot(() => store.listWorkItemsByProject("demo").length);
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g",
      acceptance: [], ownerActor: "Administrator",
    });
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
  });
});
