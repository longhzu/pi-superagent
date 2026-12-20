import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createPagedCursorService } from "./work-item-cursor.js";
import { createSnapshotService, type SnapshotScope } from "./work-item-snapshot.js";
import { compileFilterPlan, type FilterPlanInput } from "./work-item-filter.js";

// P0-035: cursors bind actor, scope, filter, snapshot and last position; anything else is stale.
const scope = (over: Partial<SnapshotScope> = {}): SnapshotScope => ({
  actor: "Administrator", projectId: "demo", sessionId: null, role: "owner",
  metric: "created", period: "today", from: null, to: null, state: null, q: null, ...over,
});
const basePlanInput: FilterPlanInput = {
  actor: "Administrator", visibleProjectIds: ["demo"], role: "owner", metric: "created",
  period: "today", at: Date.parse("2026-12-16T04:00:00.000Z"),
};
const plan = (over: Partial<FilterPlanInput> = {}) => compileFilterPlan({ ...basePlanInput, ...over });

describe("paged cursor binding (P0-035)", () => {
  it("issues and verifies a first-page cursor", () => {
    const snapshots = createSnapshotService("test-secret");
    const cursors = createPagedCursorService(snapshots);
    const token = cursors.issue({ scope: scope(), plan: plan(), waterMark: 10 });
    const verified = cursors.verify(token, { actor: "Administrator", scope: scope(), plan: plan(), waterMark: 10 });
    assert.ok(verified);
    assert.equal(verified!.position, null);
  });

  it("carries the last position for continuation", () => {
    const snapshots = createSnapshotService("test-secret");
    const cursors = createPagedCursorService(snapshots);
    const token = cursors.issue({
      scope: scope(), plan: plan(), waterMark: 10,
      position: { lastCreatedAt: "2026-12-16T04:00:00.000Z", lastId: "W-9" },
    });
    const verified = cursors.verify(token, { actor: "Administrator", scope: scope(), plan: plan(), waterMark: 10 });
    assert.deepEqual(verified!.position, { lastCreatedAt: "2026-12-16T04:00:00.000Z", lastId: "W-9" });
  });

  it("rejects a cursor from another actor", () => {
    const snapshots = createSnapshotService("test-secret");
    const cursors = createPagedCursorService(snapshots);
    const token = cursors.issue({ scope: scope(), plan: plan(), waterMark: 10 });
    assert.equal(cursors.verify(token, { actor: "someone-else", scope: scope(), plan: plan(), waterMark: 10 }), null);
  });

  it("rejects a cursor under a different filter or project", () => {
    const snapshots = createSnapshotService("test-secret");
    const cursors = createPagedCursorService(snapshots);
    const token = cursors.issue({ scope: scope(), plan: plan(), waterMark: 10 });
    assert.equal(cursors.verify(token, { actor: "Administrator", scope: scope({ projectId: "other" }), plan: plan(), waterMark: 10 }), null);
    assert.equal(cursors.verify(token, { actor: "Administrator", scope: scope(), plan: plan({ metric: "accepted" }), waterMark: 10 }), null);
    assert.equal(cursors.verify(token, { actor: "Administrator", scope: scope(), plan: plan({ q: "orders" }), waterMark: 10 }), null);
  });

  it("rejects a stale watermark (insert or withdrawal during paging)", () => {
    const snapshots = createSnapshotService("test-secret");
    const cursors = createPagedCursorService(snapshots);
    const token = cursors.issue({ scope: scope(), plan: plan(), waterMark: 10 });
    assert.equal(cursors.verify(token, { actor: "Administrator", scope: scope(), plan: plan(), waterMark: 11 }), null);
  });

  it("rejects tampered tokens", () => {
    const snapshots = createSnapshotService("test-secret");
    const cursors = createPagedCursorService(snapshots);
    const token = cursors.issue({ scope: scope(), plan: plan(), waterMark: 10 });
    assert.equal(cursors.verify(`${token}x`, { actor: "Administrator", scope: scope(), plan: plan(), waterMark: 10 }), null);
    const body = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { s: string; f: string };
    const forged = Buffer.from(JSON.stringify({ s: body.s, f: "0".repeat(64) }), "utf8").toString("base64url");
    assert.equal(cursors.verify(forged, { actor: "Administrator", scope: scope(), plan: plan(), waterMark: 10 }), null);
  });

  it("rejects an expired snapshot", () => {
    const snapshots = createSnapshotService("test-secret", 1000);
    const cursors = createPagedCursorService(snapshots);
    const issuedAt = Date.now();
    const token = cursors.issue({ scope: scope(), plan: plan(), waterMark: 10 });
    assert.ok(cursors.verify(token, { actor: "Administrator", scope: scope(), plan: plan(), waterMark: 10, nowMs: issuedAt + 500 }));
    assert.equal(cursors.verify(token, { actor: "Administrator", scope: scope(), plan: plan(), waterMark: 10, nowMs: issuedAt + 2000 }), null);
  });

  it("does not log the cursor in plain text: base64url only", () => {
    const snapshots = createSnapshotService("test-secret");
    const cursors = createPagedCursorService(snapshots);
    const token = cursors.issue({ scope: scope(), plan: plan(), waterMark: 10 });
    assert.ok(/^[A-Za-z0-9_-]+$/.test(token));
  });
});
