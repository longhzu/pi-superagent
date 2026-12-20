import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createSnapshotService, type SnapshotScope } from "./work-item-snapshot.js";

const scope = (over: Partial<SnapshotScope> = {}): SnapshotScope => ({
  actor: "Administrator", projectId: "orders", sessionId: null, role: "owner",
  metric: "created", period: "today", from: null, to: null, state: null, q: null, ...over,
});

describe("snapshot tokens", () => {
  it("issues and verifies a legitimate token", () => {
    const svc = createSnapshotService("test-secret");
    const token = svc.issue({ scope: scope(), waterMark: 42 });
    const payload = svc.verify(token, { actor: "Administrator", scope: scope() });
    assert.ok(payload);
    assert.equal(payload!.waterMark, 42);
    assert.equal(payload!.scopeKey, "project:orders");
  });

  it("rejects a tampered body", () => {
    const svc = createSnapshotService("test-secret");
    const token = svc.issue({ scope: scope(), waterMark: 42 });
    const [body] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString("utf8")), waterMark: 999 })).toString("base64url");
    assert.equal(svc.verify(`${forged}.${token.split(".")[1]!}`, { actor: "Administrator", scope: scope() }), null);
  });

  it("rejects a token signed with another secret", () => {
    const a = createSnapshotService("secret-a");
    const b = createSnapshotService("secret-b");
    const token = a.issue({ scope: scope(), waterMark: 1 });
    assert.equal(b.verify(token, { actor: "Administrator", scope: scope() }), null);
  });

  it("rejects another actor", () => {
    const svc = createSnapshotService("test-secret");
    const token = svc.issue({ scope: scope(), waterMark: 1 });
    assert.equal(svc.verify(token, { actor: "someone-else", scope: scope() }), null);
  });

  it("rejects changed project or period", () => {
    const svc = createSnapshotService("test-secret");
    const token = svc.issue({ scope: scope(), waterMark: 1 });
    assert.equal(svc.verify(token, { actor: "Administrator", scope: scope({ projectId: "other" }) }), null);
    assert.equal(svc.verify(token, { actor: "Administrator", scope: scope({ period: "week" }) }), null);
  });

  it("expires and does not extend its own validity", () => {
    const svc = createSnapshotService("test-secret", 1000);
    const token = svc.issue({ scope: scope(), waterMark: 1, ttlMs: 1000 });
    assert.ok(svc.verify(token, { actor: "Administrator", scope: scope(), nowMs: Date.now() + 500 }));
    assert.equal(svc.verify(token, { actor: "Administrator", scope: scope(), nowMs: Date.now() + 2000 }), null);
  });

  it("detects staleness when the business watermark moved", () => {
    const svc = createSnapshotService("test-secret");
    const token = svc.issue({ scope: scope(), waterMark: 42 });
    const payload = svc.verify(token, { actor: "Administrator", scope: scope() })!;
    assert.equal(svc.isStale(payload, 42), false);
    assert.equal(svc.isStale(payload, 43), true);
  });

  it("a fresh service (restart) rejects old tokens safely", () => {
    const before = createSnapshotService();
    const token = before.issue({ scope: scope(), waterMark: 1 });
    const after = createSnapshotService();
    assert.equal(after.verify(token, { actor: "Administrator", scope: scope() }), null);
  });

  it("never leaks the secret into the token body", () => {
    const svc = createSnapshotService("my-secret-value");
    const token = svc.issue({ scope: scope(), waterMark: 1 });
    assert.ok(!token.includes("my-secret-value"));
  });
});
