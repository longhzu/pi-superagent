import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { buildNotificationIntent, notificationDedupKey } from "./notification-intent.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-notify-merge-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return store;
}

describe("notification merge does not swallow approvals and decisions (P1-020)", () => {
  it("two approvals produce two notifications", () => {
    const store = fixture();
    const a = buildNotificationIntent({ recipient: "Administrator", channel: "panel", targetTicketId: "T-1", factId: "approval-1", kind: "approval_needed" });
    const b = buildNotificationIntent({ recipient: "Administrator", channel: "panel", targetTicketId: "T-2", factId: "approval-2", kind: "approval_needed" });
    assert.notEqual(a.intent!.dedupKey, b.intent!.dedupKey, "two approvals have distinct keys");
    store.enqueueNotification({ dedupKey: a.intent!.dedupKey, recipient: "Administrator", channel: "panel", targetTicketId: "T-1", factId: "approval-1", kind: "approval_needed" });
    store.enqueueNotification({ dedupKey: b.intent!.dedupKey, recipient: "Administrator", channel: "panel", targetTicketId: "T-2", factId: "approval-2", kind: "approval_needed" });
    assert.equal(store.listNotificationOutbox().length, 2, "both approvals are delivered");
  });

  it("different recipients produce different notifications", () => {
    const store = fixture();
    const a = buildNotificationIntent({ recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    const b = buildNotificationIntent({ recipient: "someone-else", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    assert.notEqual(a.intent!.dedupKey, b.intent!.dedupKey);
    store.enqueueNotification({ dedupKey: a.intent!.dedupKey, recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    store.enqueueNotification({ dedupKey: b.intent!.dedupKey, recipient: "someone-else", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    assert.equal(store.listNotificationOutbox().length, 2);
  });

  it("merging the same fact is idempotent", () => {
    const store = fixture();
    const key = notificationDedupKey({ recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    store.enqueueNotification({ dedupKey: key, recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    const second = store.enqueueNotification({ dedupKey: key, recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    assert.equal(second.duplicate, true);
    assert.equal(store.listNotificationOutbox().length, 1);
  });

  it("an old and a new fact coexist without swallowing the unread one", () => {
    const store = fixture();
    const oldKey = notificationDedupKey({ recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "old-fact", kind: "decision_needed" });
    const newKey = notificationDedupKey({ recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "new-fact", kind: "decision_needed" });
    store.enqueueNotification({ dedupKey: oldKey, recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "old-fact", kind: "decision_needed" });
    store.enqueueNotification({ dedupKey: newKey, recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "new-fact", kind: "decision_needed" });
    // Mark the old one SENT; the unread new one is still present.
    const old = store.listNotificationOutbox().find((m) => m.factId === "old-fact")!;
    store.markNotificationOutboxState(old.id, "SENT");
    assert.equal(store.listNotificationOutbox("QUEUED").length, 1, "the unread new fact is not swallowed");
    assert.equal(store.listNotificationOutbox("QUEUED")[0]!.factId, "new-fact");
  });

  it("the key carries no secret or full business payload", () => {
    const key = notificationDedupKey({ recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "decision_needed" });
    assert.match(key, /^[a-f0-9]{64}$/);
    assert.ok(!key.includes("W-1"), "the raw target is hashed, not embedded");
  });
});
