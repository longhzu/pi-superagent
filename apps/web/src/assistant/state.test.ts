import { describe, expect, it } from "vitest";
import type { WorkItemHomeResponse } from "@superagent/contracts";
import { assistantHomeReducer, initialAssistantHomeState, type AssistantHomeState } from "./state";

const home = (scopeKey: string, overrides: Partial<WorkItemHomeResponse> = {}): WorkItemHomeResponse => ({
  asOf: "2026-12-16T07:00:00.000Z", timezone: "Asia/Shanghai", scopeKey,
  snapshot: `snap-${scopeKey}`, seenSeq: 3, coverage: "complete", focus: null,
  counts: { created: 0, accepted: 0, participated: 0, active: 0, needsYou: 0, blocked: 0, queued: 0 },
  changes: [], decisions: [], ...overrides,
});

const page = (scopeKey: string, items: Array<{ id: string }>, nextCursor: string | null = null) => ({
  snapshot: `snap-${scopeKey}`, total: items.length,
  items: items.map((item) => ({ ...item, title: item.id, projectId: "p", revision: 1, state: "ACTIVE" as const, phase: null, done: null, total: null, runningCount: 0, lastFact: null, factAt: null, currentAction: null, nextAction: null, nextActor: null, blockers: [], pendingDecisionCount: 0, evidenceRefs: [], createdAt: "2026-12-16T07:00:00.000Z" })),
  nextCursor,
});

function loaded(scopeKey: string): AssistantHomeState {
  return assistantHomeReducer(initialAssistantHomeState, { type: "homeLoaded", home: home(scopeKey), scopeKey });
}

describe("assistant home state model", () => {
  it("loads successfully and keeps the last sync time", () => {
    let state = assistantHomeReducer(initialAssistantHomeState, { type: "loadStarted", scopeKey: "global" });
    expect(state.status).toBe("loading");
    state = assistantHomeReducer(state, { type: "homeLoaded", home: home("global"), scopeKey: "global" });
    expect(state.status).toBe("ready");
    expect(state.home?.scopeKey).toBe("global");
    expect(state.lastSyncedAt).not.toBeNull();
    expect(state.seenSeq).toBe(3);
  });

  it("drops a late response for another scope", () => {
    let state = loaded("global");
    const before = state.home;
    state = assistantHomeReducer(state, { type: "homeLoaded", home: home("project:orders"), scopeKey: "project:orders" });
    expect(state.home).toBe(before); // the A response stays; B is dropped while A is current
  });

  it("clears everything visible on a scope switch", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "scopeChanged", scopeKey: "project:orders" });
    expect(state.home).toBeNull();
    expect(state.list).toBeNull();
    expect(state.status).toBe("loading");
  });

  it("a 409 stale clears the incompatible page but keeps the last home", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "listLoaded", page: page("global", [{ id: "W-1" }]), scopeKey: "global" });
    expect(state.list?.items.length).toBe(1);
    state = assistantHomeReducer(state, { type: "stale", scopeKey: "global" });
    expect(state.status).toBe("stale");
    expect(state.list).toBeNull();
    expect(state.home).not.toBeNull();
  });

  it("offline keeps the last successful result and its timestamp", () => {
    let state = loaded("global");
    const syncedAt = state.lastSyncedAt;
    state = assistantHomeReducer(state, { type: "offline", scopeKey: "global" });
    expect(state.status).toBe("offline");
    expect(state.home).not.toBeNull();
    expect(state.lastSyncedAt).toBe(syncedAt);
  });

  it("appends pages without duplicates and stops at the end", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "listLoaded", page: page("global", [{ id: "W-1" }, { id: "W-2" }], "cur-1"), scopeKey: "global" });
    state = assistantHomeReducer(state, { type: "listAppended", page: page("global", [{ id: "W-2" }, { id: "W-3" }], null), scopeKey: "global" });
    expect(state.list?.items.map((item) => item.id)).toEqual(["W-1", "W-2", "W-3"]);
    expect(state.list?.nextCursor).toBeNull();
  });

  it("polling never changes the selected focus or the seen position", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "focusSelected", focusId: "W-9", scopeKey: "global" });
    state = assistantHomeReducer(state, { type: "homeLoaded", home: home("global", { seenSeq: 5 }), scopeKey: "global" });
    expect(state.focusId).toBe("W-9");
    expect(state.seenSeq).toBe(5); // server-side position may sync, focus does not move
    state = assistantHomeReducer(state, { type: "homeLoaded", home: home("global", { seenSeq: 2 }), scopeKey: "global" });
    expect(state.seenSeq).toBe(5); // only upwards
  });

  it("explicit seen updates raise only upwards", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "seenUpdated", seenSeq: 8, scopeKey: "global" });
    expect(state.seenSeq).toBe(8);
    state = assistantHomeReducer(state, { type: "seenUpdated", seenSeq: 4, scopeKey: "global" });
    expect(state.seenSeq).toBe(8);
  });

  it("a failed refresh keeps the last data with an error message", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "failed", message: "network down", scopeKey: "global" });
    expect(state.error).toBe("network down");
    expect(state.home).not.toBeNull();
  });

  it("a failed list query clears the list without pretending the home failed", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "listLoaded", page: page("global", [{ id: "W-1" }]), scopeKey: "global" });
    state = assistantHomeReducer(state, { type: "listFailed", message: "network down", scopeKey: "global" });
    expect(state.list).toBeNull();
    expect(state.listQuery).toBeNull();
    expect(state.home).not.toBeNull();
    expect(state.error).toBe("network down");
  });

  it("a list response for another scope is dropped", () => {
    let state = loaded("global");
    state = assistantHomeReducer(state, { type: "listLoaded", page: page("project:orders", [{ id: "W-1" }]), scopeKey: "project:orders" });
    expect(state.list).toBeNull();
  });
});
