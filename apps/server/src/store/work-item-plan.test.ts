import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

// P0-014: createAssistantPlan registers the work item and first confirmed revision in the
// same transaction; replaying the same user message does not create a second plan or item.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; sessionId: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-plan-item-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  return { store, sessionId: session.id };
}

const steps = [
  { stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation" as const, dependsOn: [] },
  { stepKey: "verify", title: "Verify", instruction: "Run the checks and report.", purpose: "verification" as const, dependsOn: ["implement"] },
];

function userMessage(store: Store, sessionId: string, content: string): string {
  // The digest must be SHA-256 hex; a deterministic fixture digest keeps messages distinct.
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  return store.appendAssistantMessage({ sessionId, actor: "Administrator", role: "user", kind: "text", content, contextDigest: createHash("sha256").update(content).digest("hex") }).id;
}

describe("assistant plan registers the work item (P0-014)", () => {
  it("creates plan, item and first revision together", () => {
    const { store, sessionId } = fixture();
    const messageId = userMessage(store, sessionId, "Ship the orchestration feature");
    const created = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator",
      title: "Ship it", summary: "Two steps.", steps, sourceMessageId: messageId,
      originalRequest: "Ship the orchestration feature",
    });
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
    const item = store.listWorkItemsByProject("demo")[0]!;
    assert.equal(item.originKind, "assistant_plan");
    assert.equal(item.originKey, messageId);
    assert.equal(item.ownerActor, "Administrator");
    assert.equal(item.originalRequest, "Ship the orchestration feature", "the user's own text, not the model summary");
    const revision = store.latestWorkItemRevision(item.id)!;
    assert.equal(revision.revision, 1);
    assert.equal(revision.planId, created.plan.id);
  });

  it("replays the same message without a second plan or item", () => {
    const { store, sessionId } = fixture();
    const messageId = userMessage(store, sessionId, "Ship the orchestration feature");
    const first = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator",
      title: "Ship it", summary: "Two steps.", steps, sourceMessageId: messageId, originalRequest: "Ship the orchestration feature",
    });
    const second = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator",
      title: "Ship it", summary: "Two steps.", steps, sourceMessageId: messageId, originalRequest: "Ship the orchestration feature",
    });
    assert.equal(second.plan.id, first.plan.id);
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
    assert.equal(store.listAssistantPlans("Administrator").length, 1);
  });

  it("refuses a source message from another session or actor", () => {
    const { store, sessionId } = fixture();
    const other = store.openAssistantSession({ scope: "project", projectId: "other", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
    const messageId = userMessage(store, other.id, "A message from another session");
    assert.throws(() => store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator",
      title: "Ship it", summary: "Two steps.", steps, sourceMessageId: messageId,
    }), /another session/);
    assert.throws(() => store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Other",
      title: "Ship it", summary: "Two steps.", steps, sourceMessageId: "MSG-missing",
    }), /not found/);
    assert.equal(store.listWorkItemsByProject("demo").length, 0, "refusals leave no partial rows");
  });

  it("keeps the plan replay shape unchanged for callers without a source message", () => {
    const { store, sessionId } = fixture();
    const created = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps });
    assert.equal(created.plan.status, "ACTIVE");
    assert.equal(created.steps.length, 2);
    // Without a source message the item still registers under the plan id.
    const item = store.listWorkItemsByProject("demo")[0]!;
    assert.equal(item.originKey, created.plan.id);
  });
});
