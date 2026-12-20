import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";

// P0-016: direct creations (task page / assistant) register one standalone work item with the
// server-confirmed actor, project and original text. Retries with the same event id reuse it.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; source: LocalPanelSource } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-direct-item-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return { store, source: new LocalPanelSource(store) };
}

describe("standalone work items for direct creations (P0-016)", () => {
  it("registers one standalone item with the real actor, project and original text", () => {
    const { store, source } = fixture();
    const submitted = source.submit({
      projectId: "demo", requestText: "Prevent duplicate orders in the checkout flow.", actor: "Administrator",
      eventId: "assistant-ASM-1-1", metadata: { createdBy: "assistant", sessionId: "ASM-1" },
    });
    const items = store.listWorkItemsByProject("demo");
    assert.equal(items.length, 1);
    const item = items[0]!;
    assert.equal(item.originKind, "source_event");
    assert.equal(item.originKey, submitted.event.id);
    assert.equal(item.ownerActor, "Administrator");
    assert.equal(item.originalRequest, "Prevent duplicate orders in the checkout flow.");
    // No invented steps: the item has no ticket-step mappings.
    assert.equal(store.latestWorkItemRevision(item.id) !== null, true);
    const mappings = store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets WHERE role='step'").get() as { c: number };
    assert.equal(mappings.c, 0);
  });

  it("a retry with the same event id reuses the same Ticket and item", () => {
    const { store, source } = fixture();
    const first = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders now.", actor: "Administrator", eventId: "task-retry-1" });
    const second = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders now.", actor: "Administrator", eventId: "task-retry-1" });
    assert.equal(second.ticketId, first.ticketId);
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
  });

  it("does not merge tickets by adjacent time or title", () => {
    const { store, source } = fixture();
    const a = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders.", actor: "Administrator", eventId: "task-a" });
    const b = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders.", actor: "Administrator", eventId: "task-b" });
    assert.notEqual(a.ticketId, b.ticketId);
    assert.equal(store.listWorkItemsByProject("demo").length, 2, "distinct source events stay distinct");
  });

  it("keeps the old task API shape: the returned summary is unchanged", () => {
    const { store, source } = fixture();
    const submitted = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders.", actor: "Administrator" });
    const task = store.getTask(submitted.ticketId);
    assert.equal(task.state, "DRAFT");
    assert.equal(task.projectId, "demo");
    assert.equal(typeof task.id, "string");
  });
});
