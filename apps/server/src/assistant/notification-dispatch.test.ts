import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { dispatchOutbox, retryFailedNotifications } from "./notification-dispatch.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-notify-dispatch-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return store;
}

describe("notification dispatch (P1-019)", () => {
  it("dispatching the same message twice delivers once", async () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "k1", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "x" });
    let deliveries = 0;
    const adapter = async () => { deliveries += 1; return true; };
    const first = await dispatchOutbox(store, { panel: adapter });
    const second = await dispatchOutbox(store, { panel: adapter });
    assert.equal(first.sent, 1);
    assert.equal(second.dispatched, 0, "the second dispatch finds nothing queued");
    assert.equal(deliveries, 1, "the message was delivered once");
    assert.equal(store.listNotificationOutbox("SENT").length, 1);
  });

  it("two concurrent dispatchers cannot both claim the same queued message", async () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "k1", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "x" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let deliveries = 0;
    const adapter = async () => {
      deliveries += 1;
      await gate;
      return true;
    };
    const first = dispatchOutbox(store, { panel: adapter }, { owner: "one", leaseMs: 5_000 });
    const second = await dispatchOutbox(store, { panel: adapter }, { owner: "two", leaseMs: 5_000 });
    release();
    const firstResult = await first;
    assert.equal(firstResult.sent, 1);
    assert.equal(second.dispatched, 0, "the leased message is invisible to the second dispatcher");
    assert.equal(deliveries, 1);
  });

  it("an expired dispatch lease becomes UNKNOWN instead of being delivered again", async () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "k1", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "x" });
    const start = new Date("2026-12-20T00:00:00.000Z");
    store.claimNotificationOutbox({ owner: "crashed", now: start, leaseMs: 1_000 });
    let deliveries = 0;
    const result = await dispatchOutbox(
      store,
      { panel: async () => { deliveries += 1; return true; } },
      { owner: "next", now: new Date(start.getTime() + 2_000), leaseMs: 5_000 },
    );
    assert.equal(result.dispatched, 0);
    assert.equal(deliveries, 0);
    assert.equal(store.listNotificationOutbox("UNKNOWN").length, 1);
  });

  it("a failed channel does not affect another channel's receipt", async () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "k1", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "x" });
    store.enqueueNotification({ dedupKey: "k2", recipient: "Administrator", channel: "email", targetItemId: "W-1", factId: "f2", kind: "y" });
    const result = await dispatchOutbox(store, {
      panel: async () => true,
      email: async () => false,
    });
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 1);
    const panelReceipt = result.receipts.find((r) => r.channel === "panel");
    const emailReceipt = result.receipts.find((r) => r.channel === "email");
    assert.equal(panelReceipt!.state, "SENT");
    assert.equal(emailReceipt!.state, "FAILED");
    // The panel receipt is not overwritten by the email failure.
    assert.equal(store.listNotificationOutbox("SENT").length, 1);
    assert.equal(store.listNotificationOutbox("FAILED").length, 1);
  });

  it("FAILED stays visible and retryable without duplicating intent", async () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "k1", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f1", kind: "x" });
    await dispatchOutbox(store, { panel: async () => false });
    assert.equal(store.listNotificationOutbox("FAILED").length, 1);
    const retried = retryFailedNotifications(store);
    assert.equal(retried, 1);
    assert.equal(store.listNotificationOutbox("QUEUED").length, 1);
    // A successful retry delivers once and marks SENT.
    const result = await dispatchOutbox(store, { panel: async () => true });
    assert.equal(result.sent, 1);
    assert.equal(store.listNotificationOutbox("SENT").length, 1);
    assert.equal(store.listNotificationOutbox().length, 1, "no duplicate message was created");
  });

  it("a message with no adapter stays queued and is never silently dropped", async () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "k1", recipient: "Administrator", channel: "webhook", targetItemId: "W-1", factId: "f1", kind: "x" });
    const result = await dispatchOutbox(store, {});
    assert.equal(result.failed, 1);
    // It stays QUEUED (not dropped) because no adapter claimed it.
    assert.equal(store.listNotificationOutbox("QUEUED").length, 1);
  });

  it("merging identical intents happens at enqueue (unique dedup key)", () => {
    const store = fixture();
    store.enqueueNotification({ dedupKey: "same", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f", kind: "x" });
    store.enqueueNotification({ dedupKey: "same", recipient: "Administrator", channel: "panel", targetItemId: "W-1", factId: "f", kind: "x" });
    assert.equal(store.listNotificationOutbox().length, 1, "identical unread intents merge into one message");
  });

  it("a real work-item decision fact is written to the same durable outbox", async () => {
    const store = fixture();
    const item = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "notify-real-fact", title: "Notify",
      goal: "Notify the owner", acceptance: [], ownerActor: "Administrator",
    }).item;
    store.appendWorkItemEvent({
      itemId: item.id, revision: 1, kind: "ticket_state_changed", actor: "system",
      sourceKind: "task", sourceId: "task:T-1:AWAITING_CONFIRMATION",
      payload: { ticketId: "T-1", from: "DRAFT", to: "AWAITING_CONFIRMATION" },
    });
    const queued = store.listNotificationOutbox("QUEUED");
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.kind, "decision_needed");
    assert.equal(queued[0]!.recipient, "Administrator");
    const dispatched = await dispatchOutbox(store, { panel: async () => true });
    assert.equal(dispatched.sent, 1);
    assert.equal(store.listNotificationOutbox("SENT").length, 1);
  });
});
