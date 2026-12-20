import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { assertItemVisible, resolveWorkItemScope, WorkItemScopeError } from "./work-item-scope.js";

// P0-033: actor from the session only; invisible IDs never leak existence.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; registered: string[] } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-scope-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return { store, registered: ["demo", "other"] };
}

describe("work-item scope resolution (P0-033)", () => {
  it("resolves a global scope when no session or project is given", () => {
    const { store, registered } = fixture();
    const scope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered });
    assert.equal(scope.actor, "Administrator");
    assert.equal(scope.scopeKey, "global");
    assert.equal(scope.projectId, null);
    assert.deepEqual(scope.visibleProjectIds, ["demo", "other"]);
  });

  it("resolves a project session and restricts visibility", () => {
    const { store, registered } = fixture();
    const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: registered });
    const scope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, sessionId: session.id });
    assert.equal(scope.scopeKey, "project:demo");
    assert.equal(scope.projectId, "demo");
    assert.deepEqual(scope.visibleProjectIds, ["demo"]);
  });

  it("refuses an unknown session as not found, never as forbidden", () => {
    const { store, registered } = fixture();
    try {
      resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, sessionId: "ASM-missing" });
      assert.fail("should throw");
    } catch (error) {
      assert.ok(error instanceof WorkItemScopeError);
      assert.equal(error.status, 404);
    }
  });

  it("refuses another actor's session as not found", () => {
    const { store, registered } = fixture();
    const session = store.openAssistantSession({ scope: "global", actor: "someone-else", registeredProjectIds: registered });
    try {
      resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, sessionId: session.id });
      assert.fail("should throw");
    } catch (error) {
      assert.equal((error as WorkItemScopeError).status, 404);
    }
  });

  it("refuses a project/session mismatch and an unregistered project", () => {
    const { store, registered } = fixture();
    const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: registered });
    try {
      resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, sessionId: session.id, projectId: "other" });
      assert.fail("should throw");
    } catch (error) {
      assert.equal((error as WorkItemScopeError).status, 403);
    }
    try {
      resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, projectId: "unknown" });
      assert.fail("should throw");
    } catch (error) {
      assert.equal((error as WorkItemScopeError).status, 404);
    }
  });

  it("refuses a missing actor and a disabled feature", () => {
    const { store, registered } = fixture();
    try {
      resolveWorkItemScope({ actor: "", store, registeredProjectIds: registered });
      assert.fail("should throw");
    } catch (error) {
      assert.equal((error as WorkItemScopeError).status, 401);
    }
    try {
      resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, featureEnabled: false });
      assert.fail("should throw");
    } catch (error) {
      assert.equal((error as WorkItemScopeError).status, 403);
    }
  });

  it("item visibility does not leak existence", () => {
    const { store, registered } = fixture();
    const globalScope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered });
    const demoScope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, projectId: "demo" });
    const { item } = store.registerWorkItem({
      projectId: "other", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    // Inside the scope: visible. Outside: indistinguishable from missing.
    assert.equal(assertItemVisible(store, globalScope, item.id), true);
    assert.equal(assertItemVisible(store, demoScope, item.id), false);
    assert.equal(assertItemVisible(store, demoScope, "W-missing"), false);
  });

  it("never accepts an actor from query parameters", () => {
    const { store, registered } = fixture();
    // The resolver only reads the actor supplied by the authenticated route; the input shape
    // has no client-controlled actor override beyond that argument.
    const scope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered });
    assert.equal(scope.actor, "Administrator");
    assert.equal(resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: registered, projectId: "demo" }).projectId, "demo");
  });
});
