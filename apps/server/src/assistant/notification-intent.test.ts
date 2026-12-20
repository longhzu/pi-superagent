import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NOTIFICATION_CHANNELS } from "@superagent/contracts";
import { buildNotificationIntent, notificationDedupKey } from "./notification-intent.js";

const base = {
  recipient: "Administrator",
  channel: "panel",
  targetItemId: "W-1",
  factId: "fact-1",
  kind: "decision_needed",
};

describe("notification intent and dedup key (P1-017)", () => {
  it("the same target+fact+recipient+channel replays to the same key", () => {
    const a = notificationDedupKey(base);
    const b = notificationDedupKey({ ...base });
    assert.equal(a, b);
  });

  it("a different target, fact or recipient changes the key", () => {
    const a = notificationDedupKey(base);
    assert.notEqual(notificationDedupKey({ ...base, targetItemId: "W-2" }), a);
    assert.notEqual(notificationDedupKey({ ...base, factId: "fact-2" }), a);
    assert.notEqual(notificationDedupKey({ ...base, recipient: "someone-else" }), a);
  });

  it("no secret enters the key", () => {
    const key = notificationDedupKey(base);
    assert.match(key, /^[a-f0-9]{64}$/);
    assert.ok(!key.includes("secret"));
  });

  it("rejects a missing recipient, unknown channel, missing fact and missing target", () => {
    assert.ok(buildNotificationIntent({ ...base, recipient: "" }).rejections.some((r) => r.code === "missingRecipient"));
    assert.ok(buildNotificationIntent({ ...base, channel: "carrier-pigeon" }).rejections.some((r) => r.code === "unknownChannel"));
    assert.ok(buildNotificationIntent({ ...base, factId: "" }).rejections.some((r) => r.code === "missingFact"));
    assert.ok(buildNotificationIntent({ ...base, targetItemId: null, targetTicketId: null }).rejections.some((r) => r.code === "missingTarget"));
  });

  it("builds a valid intent with a stable id and key", () => {
    const first = buildNotificationIntent(base);
    const second = buildNotificationIntent({ ...base });
    assert.equal(first.rejections.length, 0);
    assert.ok(first.intent);
    assert.equal(first.intent!.id, second.intent!.id, "the id is stable for the same input");
    assert.equal(first.intent!.dedupKey, second.intent!.dedupKey);
  });

  it("every channel is accepted and the enum is frozen", () => {
    for (const channel of NOTIFICATION_CHANNELS) {
      assert.equal(buildNotificationIntent({ ...base, channel }).rejections.length, 0);
    }
  });

  it("a different target is not the same intent", () => {
    const a = buildNotificationIntent(base);
    const b = buildNotificationIntent({ ...base, targetTicketId: "T-9" });
    assert.notEqual(a.intent!.id, b.intent!.id);
    assert.notEqual(a.intent!.dedupKey, b.intent!.dedupKey);
  });
});
