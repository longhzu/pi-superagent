import assert from "node:assert/strict";
import test from "node:test";
import {
  WORK_ITEM_STATES, WORK_ITEM_ROLES, WORK_ITEM_PERIODS, WORK_ITEM_METRICS,
  WORK_ITEM_ERROR_CODES, WORK_ITEM_ERROR_STATUS,
} from "../src/work-items.ts";
import type {
  WorkItemHomeResponse, WorkItemListPage, WorkItemDetailResponse,
  WorkItemSummary, WorkItemReadCursorRequest,
} from "../src/index.ts";

// P0-004: the shared DTO surface must be exhaustive enough to compile empty, list,
// step-less and evidence-bearing payloads without per-side field invention.

test("enums are frozen and complete", () => {
  assert.deepEqual(WORK_ITEM_STATES, ["ACCEPTED", "CANCELLED", "NEEDS_YOU", "BLOCKED", "ACTIVE", "QUEUED"]);
  assert.deepEqual(WORK_ITEM_ROLES, ["owner", "participant", "project"]);
  assert.deepEqual(WORK_ITEM_PERIODS, ["today", "week", "lastWeek", "month", "custom"]);
  assert.deepEqual(WORK_ITEM_METRICS, ["created", "accepted", "participated", "current"]);
  assert.deepEqual(WORK_ITEM_ERROR_CODES, [
    "INVALID_ARGUMENT", "UNAUTHENTICATED", "FEATURE_DISABLED", "FORBIDDEN", "NOT_FOUND", "SNAPSHOT_STALE", "UNAVAILABLE",
  ]);
  assert.equal(WORK_ITEM_ERROR_STATUS.SNAPSHOT_STALE, 409);
  assert.equal(WORK_ITEM_ERROR_STATUS.INVALID_ARGUMENT, 400);
  assert.equal(WORK_ITEM_ERROR_STATUS.UNAUTHENTICATED, 401);
  assert.equal(WORK_ITEM_ERROR_STATUS.FEATURE_DISABLED, 403);
  assert.equal(WORK_ITEM_ERROR_STATUS.FORBIDDEN, 403);
  assert.equal(WORK_ITEM_ERROR_STATUS.NOT_FOUND, 404);
  assert.equal(WORK_ITEM_ERROR_STATUS.UNAVAILABLE, 503);
});

const summary = (over: Partial<WorkItemSummary> = {}): WorkItemSummary => ({
  id: "W-1", title: "t", projectId: "orders", revision: 1, state: "ACTIVE", phase: "VERIFYING",
  done: 1, total: 4, runningCount: 1, lastFact: null, factAt: null, currentAction: null,
  nextAction: null, nextActor: null, blockers: [], pendingDecisionCount: 0, evidenceRefs: [],
  createdAt: "2026-12-16T07:00:00.000Z", ...over,
});

test("compiles an empty home response", () => {
  const home: WorkItemHomeResponse = {
    asOf: "2026-12-16T07:00:00.000Z", timezone: "Asia/Shanghai", scopeKey: "project:orders",
    snapshot: "opaque", seenSeq: 0, coverage: "complete", focus: null,
    counts: { created: 0, accepted: 0, participated: 0, active: 0, needsYou: 0, blocked: 0, queued: 0 },
    changes: [], decisions: [],
  };
  assert.equal(home.focus, null);
});

test("compiles an empty list page and a step-less item", () => {
  const page: WorkItemListPage = { snapshot: "opaque", total: 0, items: [], nextCursor: null };
  assert.deepEqual(page.items, []);
  const stepless = summary({ done: null, total: null, phase: null });
  assert.equal(stepless.done, null);
  assert.equal(stepless.total, null);
});

test("compiles a detail with evidence and activities", () => {
  const detail: WorkItemDetailResponse = {
    item: summary({ evidenceRefs: ["T-1/event/9"] }),
    originalRequest: "original words",
    revision: { revision: 2, goal: "g", acceptance: ["a"], createdAt: "2026-12-16T07:00:00.000Z", changeReason: null },
    steps: [{ stepId: "s1", stepKey: "k1", title: "step", done: false, ticketIds: [], blockers: [] }],
    activities: [{ seq: 9, kind: "delivery", actor: "Administrator", at: "2026-12-16T07:00:00.000Z", summary: "delivered" }],
    evidence: [{ ref: "T-1/event/9", kind: "delivery", valid: true, at: "2026-12-16T07:00:00.000Z" }],
    nextCursor: null,
  };
  assert.equal(detail.evidence[0]?.valid, true);
});

test("read-cursor request shape", () => {
  const req: WorkItemReadCursorRequest = { scopeKey: "global", seenSeq: 12, snapshot: "opaque" };
  assert.equal(req.scopeKey, "global");
});
