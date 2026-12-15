import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "./local-panel-source.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture(): { store: Store; source: LocalPanelSource } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-panel-source-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

const request = "Build a small feature with its tests";

describe("local panel source", () => {
  it("creates a new Ticket for every submit when no fixed event id is passed", () => {
    const { store, source } = fixture();
    const first = source.submit({ projectId: "demo", requestText: request, actor: "Administrator" });
    const second = source.submit({ projectId: "demo", requestText: request, actor: "Administrator" });
    assert.notEqual(first.ticketId, second.ticketId);
    assert.equal(store.listTasks().length, 2);
    assert.match(first.event.id, /^[0-9a-f-]{36}$/);
    // Nothing was passed to mark the source, so the event carries no marker at all.
    assert.deepEqual(store.getSourceEvent(first.ticketId).metadata, {});
  });

  it("creates one Ticket for a fixed event id and keeps the source marker", () => {
    const { store, source } = fixture();
    const input = {
      projectId: "demo", requestText: request, actor: "Administrator",
      eventId: "assistant-message-1", metadata: { createdBy: "assistant" },
    };
    const first = source.submit(input);
    // The same message sent again names the same event, so it is answered with the Ticket that already exists.
    const again = source.submit(input);
    assert.equal(again.ticketId, first.ticketId);
    assert.equal(store.listTasks().length, 1);
    assert.equal(first.event.id, "assistant-message-1");
    const stored = store.getSourceEvent(first.ticketId);
    assert.equal(stored.id, "assistant-message-1");
    assert.deepEqual(stored.metadata, { createdBy: "assistant" });
    // The marker is a copy: changing the object afterwards does not rewrite what was stored.
    assert.ok(Object.isFrozen(first.event.metadata));
  });

  it("refuses a fixed event id that is empty or not well formed", () => {
    const { store, source } = fixture();
    for (const eventId of ["", "-leading-hyphen", "has spaces", "x".repeat(121)]) {
      assert.throws(() => source.submit({ projectId: "demo", requestText: request, actor: "Administrator", eventId }), /Event id must be 1-120/);
    }
    assert.equal(store.listTasks().length, 0);
    source.submit({ projectId: "demo", requestText: request, actor: "Administrator", eventId: "Ticket.42:round_1" });
    assert.equal(store.listTasks().length, 1);
  });
});
