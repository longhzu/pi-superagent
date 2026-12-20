import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

// P0-022: a monotonically rising per-actor read cursor, bounded by the snapshot's displayed seq.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): Store {
  const directory = mkdtempSync(join(tmpdir(), "superagent-reads-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return store;
}

describe("work-item read cursors (P0-022)", () => {
  it("starts at zero and advances on the first explicit seen", () => {
    const store = fixture();
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 0);
    assert.equal(store.advanceWorkItemReadCursor("Administrator", "global", 10, 10), 10);
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 10);
  });

  it("rises only upwards; an older cursor is a no-op", () => {
    const store = fixture();
    store.advanceWorkItemReadCursor("Administrator", "global", 20, 20);
    assert.equal(store.advanceWorkItemReadCursor("Administrator", "global", 5, 20), 20, "out-of-order old request changes nothing");
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 20);
    // Same value is idempotent.
    assert.equal(store.advanceWorkItemReadCursor("Administrator", "global", 20, 20), 20);
  });

  it("never exceeds the snapshot's displayed upper bound", () => {
    const store = fixture();
    assert.equal(store.advanceWorkItemReadCursor("Administrator", "project:demo", 99, 40), 40);
    assert.equal(store.getWorkItemReadCursor("Administrator", "project:demo"), 40);
  });

  it("keeps actors and scopes separate", () => {
    const store = fixture();
    store.advanceWorkItemReadCursor("Administrator", "global", 7, 7);
    store.advanceWorkItemReadCursor("someone-else", "global", 3, 7);
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 7);
    assert.equal(store.getWorkItemReadCursor("someone-else", "global"), 3);
    assert.equal(store.getWorkItemReadCursor("Administrator", "project:demo"), 0);
  });

  it("business events do not move the cursor by themselves", () => {
    const store = fixture();
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [],
    });
    store.advanceWorkItemReadCursor("Administrator", "global", 5, 5);
    store.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "created", sourceKind: "test", sourceId: "e1" });
    store.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "note", sourceKind: "test", sourceId: "e2" });
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 5, "only explicit seen raises the cursor");
  });

  it("rejects malformed cursors", () => {
    const store = fixture();
    assert.throws(() => store.advanceWorkItemReadCursor("", "global", 1, 1), /actor/);
    assert.throws(() => store.advanceWorkItemReadCursor("Administrator", "", 1, 1), /scope/);
    assert.throws(() => store.advanceWorkItemReadCursor("Administrator", "global", -1, 5), /non-negative/);
    assert.throws(() => store.advanceWorkItemReadCursor("Administrator", "global", 1.5, 5), /integer/);
  });

  it("survives a restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-reads-restart-"));
    const file = join(directory, "control.db");
    const first = new Store(file);
    first.advanceWorkItemReadCursor("Administrator", "project:demo", 12, 12);
    first.close();
    const second = new Store(file);
    stores.push(second);
    assert.equal(second.getWorkItemReadCursor("Administrator", "project:demo"), 12);
  });
});
