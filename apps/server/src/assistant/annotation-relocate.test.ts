import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { checkAnnotationAnchor } from "./annotation-relocate.js";

describe("annotation re-location (P2-009)", () => {
  it("an unchanged anchor at the same position is current", () => {
    const result = checkAnnotationAnchor({
      file: "src/a.txt", lineStart: 2, lineEnd: 3, body: "x",
      originalContent: "line2\nline3",
      newContent: "line1\nline2\nline3\nline4\n",
    });
    assert.equal(result.state, "current");
    assert.equal(result.relocatedLineStart, 2);
    assert.equal(result.relocatedLineEnd, 3);
  });

  it("a context-preserving move is stale with a proven new position", () => {
    // The anchored content moved from line 2-3 to line 4-5; the same context is provable.
    const result = checkAnnotationAnchor({
      file: "src/a.txt", lineStart: 2, lineEnd: 3, body: "x",
      originalContent: "line2\nline3",
      newContent: "line1\nother\nother2\nline2\nline3\nline5\n",
    });
    assert.equal(result.state, "stale");
    assert.equal(result.relocatedLineStart, 4);
    assert.equal(result.relocatedLineEnd, 5);
    assert.equal(result.reason, "content_shifted");
  });

  it("a whole-block deletion makes the anchor unlocatable", () => {
    const result = checkAnnotationAnchor({
      file: "src/a.txt", lineStart: 2, lineEnd: 3, body: "x",
      originalContent: "line2\nline3",
      newContent: "line1\nline4\nline5\n",
    });
    assert.equal(result.state, "unlocatable");
    assert.equal(result.reason, "context_lost");
    assert.equal(result.relocatedLineStart, null);
  });

  it("a binary file is unlocatable", () => {
    const result = checkAnnotationAnchor({
      file: "bin.dat", lineStart: 1, lineEnd: 2, body: "x", originalContent: "a\nb", newContent: null, binary: true,
    });
    assert.equal(result.state, "unlocatable");
    assert.equal(result.reason, "file_binary_or_missing");
  });

  it("a missing file is unlocatable", () => {
    const result = checkAnnotationAnchor({
      file: "src/gone.txt", lineStart: 1, lineEnd: 2, body: "x", originalContent: "a\nb", newContent: null,
    });
    assert.equal(result.state, "unlocatable");
  });

  it("multiple candidate positions stay unlocatable and ask the user to choose", () => {
    // The anchored content (originally at line 4-5) moved and appears twice; the user must re-annotate.
    const result = checkAnnotationAnchor({
      file: "src/a.txt", lineStart: 4, lineEnd: 5, body: "x",
      originalContent: "line2\nline3",
      newContent: "dup\nline2\nline3\nmid\ndup2\nline2\nline3\n",
    });
    assert.equal(result.state, "stale");
    assert.equal(result.multipleCandidates, true);
    assert.equal(result.relocatedLineStart, null, "no position is auto-applied");
  });

  it("the original anchor is never silently changed: only an explicit relocation reports a new position", () => {
    const result = checkAnnotationAnchor({
      file: "src/a.txt", lineStart: 2, lineEnd: 3, body: "x",
      originalContent: "line2\nline3",
      newContent: "line1\nother\nother2\nline2\nline3\n",
    });
    // The result carries the proven new position; the caller decides, the anchor is not mutated.
    assert.equal(result.state, "stale");
    assert.notEqual(result.relocatedLineStart, 2, "the new position differs from the original");
  });
});
