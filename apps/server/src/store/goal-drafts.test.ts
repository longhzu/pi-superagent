import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-goal-draft-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const session = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: [] });
  return { store, session };
}

describe("goal drafts (P1-003)", () => {
  it("persists a recoverable draft with one unresolved clarification action", () => {
    const { store, session } = fixture();
    const draft = store.createGoalDraft({
      sessionId: session.id, projectId: "demo", actor: "Administrator",
      originalRequest: "/plan demo 把所有订单都导出并发送给大家", question: "这个目标覆盖哪些数据范围？",
    });
    assert.equal(draft.status, "OPEN");
    assert.equal(draft.originalRequest, "/plan demo 把所有订单都导出并发送给大家");
    assert.equal(store.getOpenGoalDraft("Administrator", "demo")?.id, draft.id);
  });

  it("reuses the same open draft for a repeated ambiguous question", () => {
    const { store, session } = fixture();
    const first = store.createGoalDraft({ sessionId: session.id, projectId: "demo", actor: "Administrator", originalRequest: "q1", question: "范围？" });
    const second = store.createGoalDraft({ sessionId: session.id, projectId: "demo", actor: "Administrator", originalRequest: "q2", question: "范围？" });
    assert.equal(second.id, first.id, "a repeated question must not create a second pending action");
    assert.equal(store.listGoalDrafts("Administrator", "demo").filter((d) => d.status === "OPEN").length, 1);
  });

  it("keeps drafts separate per actor and project", () => {
    const { store, session } = fixture();
    store.createGoalDraft({ sessionId: session.id, projectId: "demo", actor: "Administrator", originalRequest: "a", question: "范围？" });
    store.createGoalDraft({ sessionId: session.id, projectId: "other", actor: "Administrator", originalRequest: "b", question: "范围？" });
    store.createGoalDraft({ sessionId: session.id, projectId: "demo", actor: "someone-else", originalRequest: "c", question: "范围？" });
    assert.equal(store.getOpenGoalDraft("Administrator", "demo")?.originalRequest, "a");
    assert.equal(store.getOpenGoalDraft("Administrator", "other")?.originalRequest, "b");
    assert.equal(store.getOpenGoalDraft("someone-else", "demo")?.originalRequest, "c");
  });

  it("resolves a draft to ANSWERED or CANCELLED exactly once", () => {
    const { store, session } = fixture();
    const draft = store.createGoalDraft({ sessionId: session.id, projectId: "demo", actor: "Administrator", originalRequest: "a", question: "范围？" });
    const answered = store.resolveGoalDraft(draft.id, "ANSWERED", "Administrator");
    assert.equal(answered?.status, "ANSWERED");
    // A second resolve does not change it again.
    const again = store.resolveGoalDraft(draft.id, "CANCELLED", "Administrator");
    assert.equal(again?.status, "ANSWERED");
    assert.equal(store.getOpenGoalDraft("Administrator", "demo"), null);
  });

  it("survives a restart on the same database file", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-goal-draft-restart-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "control.db");
    const first = new Store(file);
    const session = first.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: [] });
    first.createGoalDraft({ sessionId: session.id, projectId: "demo", actor: "Administrator", originalRequest: "原话", question: "范围？" });
    first.close();
    const second = new Store(file);
    cleanups.push(() => second.close());
    const recovered = second.getOpenGoalDraft("Administrator", "demo");
    assert.equal(recovered?.originalRequest, "原话");
    assert.equal(recovered?.question, "范围？");
  });

  it("does not count a draft as a work item, revision or progress", () => {
    const { store, session } = fixture();
    store.registerWorkItem({ projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator" });
    const item = store.listWorkItemsByProject("demo")[0]!;
    const itemsBefore = store.listWorkItemsByProject("demo").length;
    const revisionsBefore = store.listWorkItemRevisions(item.id).length;
    store.createGoalDraft({ sessionId: session.id, projectId: "demo", actor: "Administrator", originalRequest: "a", question: "范围？" });
    assert.equal(store.listWorkItemsByProject("demo").length, itemsBefore, "a draft is not a work item");
    assert.equal(store.listWorkItemRevisions(item.id).length, revisionsBefore, "a draft is not a confirmed revision");
  });
});
