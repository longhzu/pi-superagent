import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-notify-outbox-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return store;
}

describe("notification outbox (P1-018)", () => {
  it("a committed business fact makes the message visible", () => {
    const store = fixture();
    const enqueued = store.enqueueNotification({
      dedupKey: "k1", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed",
    });
    assert.equal(enqueued.duplicate, false);
    const queued = store.listNotificationOutbox("QUEUED");
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.dedupKey, "k1");
    assert.equal(queued[0]!.state, "QUEUED");
  });

  it("a rolled-back transaction removes the message with the fact", () => {
    const store = fixture();
    // A transaction that enqueues then throws leaves no message.
    assert.throws(() => store.transaction(() => {
      store.enqueueNotification({ dedupKey: "k2", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f2", kind: "x" });
      throw new Error("rollback");
    }), /rollback/);
    assert.equal(store.listNotificationOutbox("QUEUED").length, 0);
  });

  it("a repeated fact produces a single message", () => {
    const store = fixture();
    const first = store.enqueueNotification({ dedupKey: "k3", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f3", kind: "x" });
    const second = store.enqueueNotification({ dedupKey: "k3", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f3", kind: "x" });
    assert.equal(second.duplicate, true);
    assert.equal(second.id, first.id, "the repeated fact reuses the same message");
    assert.equal(store.listNotificationOutbox("QUEUED").length, 1);
  });

  it("a receipt marks the message and never creates a second intent", () => {
    const store = fixture();
    const enqueued = store.enqueueNotification({ dedupKey: "k4", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f4", kind: "x" });
    assert.equal(store.markNotificationOutboxState(enqueued.id, "SENT"), true);
    assert.equal(store.listNotificationOutbox("QUEUED").length, 0);
    assert.equal(store.listNotificationOutbox("SENT").length, 1);
    // A second mark on the same message is a no-op (no new intent).
    assert.equal(store.markNotificationOutboxState(enqueued.id, "FAILED"), false);
    assert.equal(store.listNotificationOutbox().length, 1);
  });

  it("no secret enters the message body", () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "k5", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f5", kind: "x" });
    const row = store.db.prepare("SELECT * FROM notification_outbox WHERE dedup_key='k5'").get() as Record<string, unknown>;
    const values = Object.values(row).map((v) => String(v)).join(" ");
    assert.ok(!/secret|password|api[_-]?key/i.test(values), "no secret-shaped value in the row");
  });
});
