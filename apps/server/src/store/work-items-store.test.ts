import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

// P0-013: idempotent work-item registration primitives.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; directory: string; file: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-work-items-"));
  const file = join(directory, "control.db");
  const store = new Store(file);
  stores.push(store);
  return { store, directory, file };
}

const baseInput = {
  projectId: "demo", originKind: "manual" as const, originKey: "key-1",
  title: "Prevent duplicate orders", goal: "Only fix duplicate submissions.",
  acceptance: ["duplicate submit is rejected"],
};

describe("work-item registration", () => {
  it("creates a work item with its first confirmed revision once", () => {
    const { store } = fixture();
    const result = store.registerWorkItem({ ...baseInput, ownerActor: "Administrator" });
    assert.equal(result.created, true);
    assert.equal(result.item.projectId, "demo");
    assert.equal(result.item.ownerActor, "Administrator");
    assert.equal(result.revision.revision, 1);
    assert.deepEqual(result.revision.acceptance, ["duplicate submit is rejected"]);
    const count = store.db.prepare("SELECT COUNT(*) AS c FROM work_items").get() as { c: number };
    assert.equal(count.c, 1);
    const revisions = store.db.prepare("SELECT COUNT(*) AS c FROM work_item_revisions").get() as { c: number };
    assert.equal(revisions.c, 1);
  });

  it("replays the same key without creating a second item or revision", () => {
    const { store } = fixture();
    const first = store.registerWorkItem({ ...baseInput, ownerActor: "Administrator" });
    const second = store.registerWorkItem({ ...baseInput, ownerActor: "Administrator" });
    assert.equal(second.created, false);
    assert.equal(second.item.id, first.item.id);
    assert.equal(second.revision.revision, first.revision.revision);
    const count = store.db.prepare("SELECT COUNT(*) AS c FROM work_items").get() as { c: number };
    assert.equal(count.c, 1);
  });

  it("keeps the same key in different projects separate", () => {
    const { store } = fixture();
    const a = store.registerWorkItem({ ...baseInput, projectId: "demo", ownerActor: "Administrator" });
    const b = store.registerWorkItem({ ...baseInput, projectId: "other", ownerActor: "Administrator" });
    assert.notEqual(a.item.id, b.item.id);
    assert.equal(a.item.projectId, "demo");
    assert.equal(b.item.projectId, "other");
  });

  it("refuses the same key with a different title or owner instead of merging", () => {
    const { store } = fixture();
    store.registerWorkItem({ ...baseInput, ownerActor: "Administrator" });
    assert.throws(() => store.registerWorkItem({ ...baseInput, title: "A different goal", ownerActor: "Administrator" }), /different title/);
    assert.throws(() => store.registerWorkItem({ ...baseInput, ownerActor: "someone-else" }), /different owner/);
    const count = store.db.prepare("SELECT COUNT(*) AS c FROM work_items").get() as { c: number };
    assert.equal(count.c, 1, "refusals must not leave extra rows");
  });

  it("leaves no orphan after a failed transaction", () => {
    const { store } = fixture();
    assert.throws(() => store.registerWorkItem({ ...baseInput, title: "" }), /title/);
    const items = store.db.prepare("SELECT COUNT(*) AS c FROM work_items").get() as { c: number };
    const revisions = store.db.prepare("SELECT COUNT(*) AS c FROM work_item_revisions").get() as { c: number };
    assert.equal(items.c, 0);
    assert.equal(revisions.c, 0);
  });

  it("rejects unknown origin kinds and empty origin keys", () => {
    const { store } = fixture();
    assert.throws(() => store.registerWorkItem({ ...baseInput, originKind: "guess" as never }), /origin kind/);
    assert.throws(() => store.registerWorkItem({ ...baseInput, originKey: "  " }), /origin key/);
  });

  it("reads items and revisions back, latest revision first", () => {
    const { store } = fixture();
    const created = store.registerWorkItem({ ...baseInput, ownerActor: "Administrator", sourceMessageId: "MSG-1", originalRequest: "only fix duplicates" });
    const item = store.getWorkItem(created.item.id);
    assert.equal(item?.sourceMessageId, "MSG-1");
    assert.equal(item?.originalRequest, "only fix duplicates");
    assert.equal(store.getWorkItem("W-missing"), null);
    assert.equal(store.latestWorkItemRevision(created.item.id)?.revision, 1);
    assert.equal(store.listWorkItemRevisions(created.item.id).length, 1);
    assert.equal(store.latestWorkItemRevision("W-missing"), null);
  });

  it("binds a plan revision uniquely when provided", () => {
    const { store } = fixture();
    const sessionId = "ASM-x";
    store.db.prepare("INSERT INTO assistant_sessions(id, scope, project_id, actor, title, state, created_at, updated_at) VALUES (?, 'project', 'demo', 'Administrator', 'seed', 'ACTIVE', datetime('now'), datetime('now'))").run(sessionId);
    const planId = "APL-x";
    store.db.prepare("INSERT INTO assistant_plans(id, session_id, project_id, actor, title, summary, status, created_at, updated_at) VALUES (?, ?, 'demo', 'Administrator', 't', 's', 'ACTIVE', datetime('now'), datetime('now'))").run(planId, sessionId);
    const a = store.registerWorkItem({ ...baseInput, planId });
    assert.equal(a.revision.planId, planId);
    // The same plan cannot be bound to a second revision row of the same item.
    assert.throws(() => store.db.prepare("INSERT INTO work_item_revisions(item_id, revision, plan_id, goal, acceptance_json, created_at) VALUES (?, 2, ?, 'g', '[]', datetime('now'))").run(a.item.id, planId), /UNIQUE|constraint/i);
  });
});
