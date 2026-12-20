import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ReviewDescription } from "@superagent/contracts";
import { validateReviewDescription, sameReviewObject } from "./review-description.js";

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
const BASE = "c".repeat(40);

const committed = (): ReviewDescription => ({
  projectId: "demo", itemId: "W-1", ticketId: "T-1", hostId: "host-1", workspaceId: "ws-1",
  baseCommit: BASE, finalHead: HEAD, finalTree: TREE, candidateKind: "committed",
  files: [{ path: "src/a.txt", lineStart: 1, lineEnd: 5 }],
});

describe("review description contract (P2-002)", () => {
  it("accepts a clean committed candidate", () => {
    assert.deepEqual(validateReviewDescription(committed(), { registeredProjectIds: ["demo"] }), []);
  });

  it("accepts an uncommitted candidate without a final tree", () => {
    const uncommitted: ReviewDescription = {
      ...committed(), candidateKind: "uncommitted", finalTree: null,
      baseTree: TREE, workspaceFingerprint: "d".repeat(64),
      files: [{ path: "src/a.txt" }],
    };
    assert.deepEqual(validateReviewDescription(uncommitted, { registeredProjectIds: ["demo"] }), []);
  });

  it("requires an uncommitted candidate to bind its base tree and workspace fingerprint", () => {
    const uncommitted: ReviewDescription = {
      ...committed(), candidateKind: "uncommitted", finalTree: null,
      baseTree: TREE, workspaceFingerprint: "d".repeat(64), files: [{ path: "src/a.txt" }],
    };
    for (const incomplete of [
      { ...uncommitted, baseTree: null },
      { ...uncommitted, baseTree: "not-a-tree" },
      { ...uncommitted, workspaceFingerprint: null },
      { ...uncommitted, workspaceFingerprint: "d".repeat(63) },
    ]) {
      const r = validateReviewDescription(incomplete, { registeredProjectIds: ["demo"] });
      assert.ok(r.some((x) => x.code === "missingWorkspaceBinding"));
    }
    const withTree = validateReviewDescription({ ...uncommitted, finalTree: TREE }, { registeredProjectIds: ["demo"] });
    assert.ok(withTree.some((x) => x.code === "missingWorkspaceBinding"));
  });

  it("rejects uncommitted-only bindings on a committed candidate", () => {
    for (const mixed of [
      { ...committed(), baseTree: TREE },
      { ...committed(), workspaceFingerprint: "d".repeat(64) },
    ]) {
      const r = validateReviewDescription(mixed, { registeredProjectIds: ["demo"] });
      assert.ok(r.some((x) => x.code === "missingWorkspaceBinding"));
    }
  });

  it("rejects a committed candidate missing its tree", () => {
    const r = validateReviewDescription({ ...committed(), finalTree: null }, { registeredProjectIds: ["demo"] });
    assert.ok(r.some((x) => x.code === "missingTree"));
  });

  it("rejects a branch name used as a commit", () => {
    const r = validateReviewDescription({ ...committed(), finalHead: "main" }, { registeredProjectIds: ["demo"] });
    assert.ok(r.some((x) => x.code === "branchNameAsCommit"));
  });

  it("rejects an absolute local path", () => {
    const r = validateReviewDescription({ ...committed(), files: [{ path: "C:\\repo\\src\\a.txt" }] }, { registeredProjectIds: ["demo"] });
    assert.ok(r.some((x) => x.code === "absolutePath"));
    const r2 = validateReviewDescription({ ...committed(), files: [{ path: "/repo/src/a.txt" }] }, { registeredProjectIds: ["demo"] });
    assert.ok(r2.some((x) => x.code === "absolutePath"));
  });

  it("rejects path traversal", () => {
    const r = validateReviewDescription({ ...committed(), files: [{ path: "src/../../etc/passwd" }] }, { registeredProjectIds: ["demo"] });
    assert.ok(r.some((x) => x.code === "pathTraversal"));
  });

  it("rejects shell arguments and credentials in paths", () => {
    const r = validateReviewDescription({ ...committed(), files: [{ path: "src/a.txt;rm -rf" }] }, { registeredProjectIds: ["demo"] });
    assert.ok(r.some((x) => x.code === "shellArgument"));
    const r2 = validateReviewDescription({ ...committed(), files: [{ path: "src/token.txt" }] }, { registeredProjectIds: ["demo"] });
    assert.ok(r2.some((x) => x.code === "credential"));
  });

  it("rejects a cross-project description", () => {
    const r = validateReviewDescription(committed(), { registeredProjectIds: ["other"] });
    assert.ok(r.some((x) => x.code === "crossProject"));
  });

  it("rejects a stale version", () => {
    const r = validateReviewDescription(committed(), { registeredProjectIds: ["demo"], currentFinalHead: "d".repeat(40) });
    assert.ok(r.some((x) => x.code === "staleVersion"));
  });

  it("the fields are sufficient to rebuild the same review object", () => {
    const a = committed();
    const b = { ...a, files: [{ path: "src/other.txt" }] };
    assert.ok(sameReviewObject(a, b), "identity fields match regardless of the file list");
    const c = { ...a, finalHead: "e".repeat(40) };
    assert.ok(!sameReviewObject(a, c), "a different final head is a different review object");
  });

  it("compares the workspace binding and complete file identity for an uncommitted candidate", () => {
    const a: ReviewDescription = {
      ...committed(), candidateKind: "uncommitted", finalTree: null,
      baseTree: TREE, workspaceFingerprint: "d".repeat(64),
      files: [{ path: "src/a.txt" }, { path: "src/b.txt" }],
    };
    assert.ok(sameReviewObject(a, structuredClone(a)));
    assert.ok(!sameReviewObject(a, { ...a, workspaceFingerprint: "e".repeat(64) }));
    assert.ok(!sameReviewObject(a, { ...a, baseTree: "e".repeat(40) }));
    assert.ok(!sameReviewObject(a, { ...a, files: [{ path: "src/a.txt" }] }));
    assert.ok(!sameReviewObject(a, { ...a, files: [{ path: "src/b.txt" }, { path: "src/a.txt" }] }));
  });
});
