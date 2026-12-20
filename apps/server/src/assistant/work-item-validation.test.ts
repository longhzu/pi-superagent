import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  validateListQuery, validateReadCursor, toWorkItemErrorResponse, WorkItemQueryError,
} from "./work-item-validation.js";
import { WorkItemScopeError } from "./work-item-scope.js";

describe("work-item query validation", () => {
  it("applies defaults and rejects an invalid limit", () => {
    const value = validateListQuery({});
    assert.equal(value.limit, 20);
    assert.equal(value.role, "owner");
    assert.equal(value.metric, "created");
    assert.equal(value.period, "today");
    assert.throws(() => validateListQuery({ limit: "0" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ limit: "101" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ limit: "abc" }), WorkItemQueryError);
  });

  it("rejects duplicate or unknown enum values", () => {
    assert.throws(() => validateListQuery({ role: "admin" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ metric: "unknown" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ period: "year" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ state: "DONE" }), WorkItemQueryError);
  });

  it("rejects inverted custom dates and missing bounds", () => {
    assert.throws(() => validateListQuery({ period: "custom" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ period: "custom", from: "2026-12-16", to: "2026-12-14" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ period: "custom", from: "16-12-2026", to: "2026-12-16" }), WorkItemQueryError);
    const ok = validateListQuery({ period: "custom", from: "2026-12-14", to: "2026-12-16" });
    assert.equal(ok.from, "2026-12-14");
  });

  it("rejects malformed cursors and snapshots", () => {
    assert.throws(() => validateListQuery({ cursor: "" }), WorkItemQueryError);
    assert.throws(() => validateListQuery({ snapshot: "" }), WorkItemQueryError);
  });

  it("validates the read-cursor body strictly", () => {
    assert.equal(validateReadCursor({ scopeKey: "global", seenSeq: 3, snapshot: "tok" }).seenSeq, 3);
    assert.throws(() => validateReadCursor({ scopeKey: "", seenSeq: 3, snapshot: "tok" }), WorkItemQueryError);
    assert.throws(() => validateReadCursor({ scopeKey: "global", seenSeq: -1, snapshot: "tok" }), WorkItemQueryError);
    assert.throws(() => validateReadCursor({ seenSeq: 3 }), WorkItemQueryError);
  });

  it("maps domain errors to stable statuses without leaking internals", () => {
    const stale = toWorkItemErrorResponse(new WorkItemQueryError("SNAPSHOT_STALE", "Snapshot is stale; refresh counts and the first page."));
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "SNAPSHOT_STALE");
    const notFound = toWorkItemErrorResponse(new WorkItemQueryError("NOT_FOUND", "Item not found."));
    assert.equal(notFound.status, 404);
    const unavailable = toWorkItemErrorResponse(new Error("SELECT * FROM secrets WHERE path = 'C:\\private'"));
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error.code, "UNAVAILABLE");
    assert.ok(!unavailable.body.error.message.includes("C:\\private"));
    assert.ok(!unavailable.body.error.message.includes("SELECT"));
    const badInput = toWorkItemErrorResponse(Object.assign(new Error("x"), { issues: [] }));
    assert.equal(badInput.status, 503); // non-domain errors are unavailable, not empty success
    const hiddenScope = toWorkItemErrorResponse(new WorkItemScopeError(404, "Project not found."));
    assert.equal(hiddenScope.status, 404);
    assert.equal(hiddenScope.body.error.code, "NOT_FOUND");
    const forbiddenScope = toWorkItemErrorResponse(new WorkItemScopeError(403, "C:\\private-project"));
    assert.equal(forbiddenScope.status, 403);
    assert.equal(forbiddenScope.body.error.code, "FORBIDDEN");
    assert.ok(!forbiddenScope.body.error.message.includes("C:\\private-project"));
  });

  it("never accepts an arbitrary actor from query params", () => {
    const value = validateListQuery({ actor: "someone-else" });
    assert.equal((value as Record<string, unknown>).actor, undefined, "actor must not survive validation");
  });
});
