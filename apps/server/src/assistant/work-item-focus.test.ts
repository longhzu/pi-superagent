import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { selectFocus, type FocusCandidate } from "./work-item-focus.js";

const cand = (over: Partial<FocusCandidate>): FocusCandidate => ({
  id: "W-1", projectId: "orders", explicitlySelected: false, lastFocusInProject: false,
  state: "ACTIVE", authorized: true, lastActivityAt: "2026-12-16T07:00:00.000Z", ...over,
});

describe("focus selection", () => {
  it("empty set yields an empty focus", () => {
    assert.deepEqual(selectFocus([]), { focusId: null, reason: null });
  });

  it("explicit choice wins and stays stable while polling", () => {
    const candidates = [
      cand({ id: "W-1", state: "NEEDS_YOU", lastActivityAt: "2026-12-16T08:00:00.000Z" }),
      cand({ id: "W-2", lastActivityAt: "2026-12-16T07:00:00.000Z" }),
    ];
    const first = selectFocus(candidates, "W-2");
    assert.equal(first.focusId, "W-2");
    // Later activity on W-1 must not steal the explicit focus.
    const later = selectFocus([
      cand({ id: "W-1", state: "NEEDS_YOU", lastActivityAt: "2026-12-16T09:00:00.000Z" }),
      cand({ id: "W-2", lastActivityAt: "2026-12-16T07:00:00.000Z" }),
    ], "W-2");
    assert.equal(later.focusId, "W-2");
  });

  it("an unauthorized or gone explicit choice falls through to the order", () => {
    const candidates = [
      cand({ id: "W-1", state: "NEEDS_YOU", authorized: false }),
      cand({ id: "W-2", state: "ACTIVE", lastActivityAt: "2026-12-16T07:00:00.000Z" }),
    ];
    const result = selectFocus(candidates, "W-1");
    assert.equal(result.focusId, "W-2");
    const missing = selectFocus(candidates, "W-404");
    assert.equal(missing.focusId, "W-2");
  });

  it("last focus in the project beats needs-you and blocked", () => {
    const candidates = [
      cand({ id: "W-1", state: "NEEDS_YOU", lastActivityAt: "2026-12-16T08:00:00.000Z" }),
      cand({ id: "W-2", state: "BLOCKED", lastActivityAt: "2026-12-16T07:00:00.000Z" }),
      cand({ id: "W-3", lastFocusInProject: true, lastActivityAt: "2026-12-16T06:00:00.000Z" }),
    ];
    assert.deepEqual(selectFocus(candidates), { focusId: "W-3", reason: "last-focus" });
  });

  it("needs-you beats blocked, blocked beats recent", () => {
    const candidates = [
      cand({ id: "W-1", state: "BLOCKED", lastActivityAt: "2026-12-16T08:00:00.000Z" }),
      cand({ id: "W-2", state: "NEEDS_YOU", lastActivityAt: "2026-12-16T06:00:00.000Z" }),
    ];
    assert.deepEqual(selectFocus(candidates), { focusId: "W-2", reason: "needs-you" });
    const blockedOnly = candidates.filter((c) => c.state === "BLOCKED");
    assert.deepEqual(selectFocus(blockedOnly), { focusId: "W-1", reason: "blocked" });
  });

  it("ties break by ID descending and recent activity is the last resort", () => {
    const candidates = [
      cand({ id: "W-10", lastActivityAt: "2026-12-16T07:00:00.000Z" }),
      cand({ id: "W-2", lastActivityAt: "2026-12-16T07:00:00.000Z" }),
      cand({ id: "W-9", lastActivityAt: "2026-12-16T05:00:00.000Z" }),
    ];
    // Tie on activity: lexicographically largest ID wins ("W-2" > "W-10" as strings).
    assert.deepEqual(selectFocus(candidates), { focusId: "W-2", reason: "recent" });
  });

  it("cross-project candidates are dropped by the caller's scope; unauthorized never wins", () => {
    const candidates = [
      cand({ id: "W-1", projectId: "orders", authorized: false, state: "NEEDS_YOU" }),
      cand({ id: "W-2", projectId: "other", authorized: false, state: "NEEDS_YOU" }),
    ];
    assert.deepEqual(selectFocus(candidates), { focusId: null, reason: null });
  });
});
