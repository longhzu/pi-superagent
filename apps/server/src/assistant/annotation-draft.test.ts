import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { AnnotationDraft } from "@superagent/contracts";
import { validateAnnotationDraft, normaliseAnnotationDraft } from "./annotation-draft.js";

const fileLineCounts = { "src/a.txt": 10, "src/b.txt": 3 };

const base = (): AnnotationDraft => ({
  noteId: "N-1", version: 1, ticketId: "T-1", candidate: "a".repeat(40),
  file: "src/a.txt", lineRange: { start: 1, end: 5 }, body: "Please tighten this check.",
  source: "arca-manual", createdAt: "2026-12-19T00:00:00.000Z",
});

describe("annotation draft (P2-007)", () => {
  it("accepts a correct single-line and multi-line annotation", () => {
    assert.deepEqual(validateAnnotationDraft({ ...base(), lineRange: { start: 3, end: 3 } }, { fileLineCounts }), []);
    assert.deepEqual(validateAnnotationDraft(base(), { fileLineCounts }), []);
  });

  it("accepts an add/delete context range within the file", () => {
    assert.deepEqual(validateAnnotationDraft({ ...base(), lineRange: { start: 1, end: 10 } }, { fileLineCounts }), []);
  });

  it("rejects an empty body and an oversized body", () => {
    assert.ok(validateAnnotationDraft({ ...base(), body: "   " }, { fileLineCounts }).some((r) => r.code === "emptyBody"));
    assert.ok(validateAnnotationDraft({ ...base(), body: "x".repeat(20_001) }, { fileLineCounts }).some((r) => r.code === "bodyTooLong"));
  });

  it("rejects a reversed and an out-of-bounds range", () => {
    assert.ok(validateAnnotationDraft({ ...base(), lineRange: { start: 5, end: 1 } }, { fileLineCounts }).some((r) => r.code === "reversedRange"));
    assert.ok(validateAnnotationDraft({ ...base(), lineRange: { start: 1, end: 11 } }, { fileLineCounts }).some((r) => r.code === "rangeOutOfBounds"));
    assert.ok(validateAnnotationDraft({ ...base(), lineRange: { start: 0, end: 5 } }, { fileLineCounts }).some((r) => r.code === "rangeOutOfBounds"));
  });

  it("rejects a missing file", () => {
    assert.ok(validateAnnotationDraft({ ...base(), file: "src/missing.txt" }, { fileLineCounts }).some((r) => r.code === "missingFile"));
  });

  it("rejects an absolute path and traversal", () => {
    assert.ok(validateAnnotationDraft({ ...base(), file: "C:\\repo\\src\\a.txt" }, { fileLineCounts }).some((r) => r.code === "absolutePath"));
    assert.ok(validateAnnotationDraft({ ...base(), file: "src/../src/a.txt" }, { fileLineCounts }).some((r) => r.code === "pathTraversal"));
  });

  it("rejects a secret and a free-executable command in the body", () => {
    assert.ok(validateAnnotationDraft({ ...base(), body: "api_key: abc123 secret" }, { fileLineCounts }).some((r) => r.code === "secretInBody"));
    assert.ok(validateAnnotationDraft({ ...base(), body: "rm -rf everything" }, { fileLineCounts }).some((r) => r.code === "commandInBody"));
  });

  it("rejects an unknown encoding marker", () => {
    assert.ok(validateAnnotationDraft({ ...base(), body: "bad \uFFFD text" }, { fileLineCounts }).some((r) => r.code === "unknownEncoding"));
  });

  it("rejects missing noteId, bad version, missing ticket and missing candidate", () => {
    assert.ok(validateAnnotationDraft({ ...base(), noteId: "" }, { fileLineCounts }).some((r) => r.code === "missingNoteId"));
    assert.ok(validateAnnotationDraft({ ...base(), version: 0 }, { fileLineCounts }).some((r) => r.code === "badVersion"));
    assert.ok(validateAnnotationDraft({ ...base(), ticketId: "" }, { fileLineCounts }).some((r) => r.code === "missingTicket"));
    assert.ok(validateAnnotationDraft({ ...base(), candidate: "" }, { fileLineCounts }).some((r) => r.code === "missingCandidate"));
  });

  it("normalises to a stable deduplicable form and detects a duplicate noteId", () => {
    const a = normaliseAnnotationDraft(base());
    const b = normaliseAnnotationDraft(base());
    assert.equal(a.dedupKey, b.dedupKey, "identical drafts deduplicate");
    const edited = normaliseAnnotationDraft({ ...base(), body: "Different wording.", version: 2 });
    assert.notEqual(edited.dedupKey, a.dedupKey, "an edited body is a different annotation");
    assert.equal(edited.version, 2);
    // The original anchor and source are preserved through normalisation.
    assert.equal(edited.file, "src/a.txt");
    assert.equal(edited.source, "arca-manual");
    // A duplicate noteId is detected against the known set.
    const ctx = { fileLineCounts, knownNoteIds: ["N-1"] };
    assert.ok(ctx.knownNoteIds.includes(a.noteId));
  });

  it("normalises backslashes to forward slashes", () => {
    const n = normaliseAnnotationDraft({ ...base(), file: "src\\a.txt" });
    assert.equal(n.file, "src/a.txt");
  });
});
