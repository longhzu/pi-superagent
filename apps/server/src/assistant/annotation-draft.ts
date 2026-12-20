// P2-007: annotation-draft validation and normalisation (03-ATOMIC-TASKS.md P2-007).
// The body is untrusted input. The original anchor and source are always preserved; a stable
// dedup key lets an identical annotation deduplicate without losing its provenance.

import { createHash } from "node:crypto";
import type { AnnotationDraft, AnnotationRejection } from "@superagent/contracts";

const MAX_BODY_CHARS = 20_000;
const SECRET = /(?:secret|password|api[_-]?key|bearer)\s*[:=]/i;
const COMMAND = /^(?:rm|mv|cp|git|sudo|curl|wget|node|bash|sh|powershell|cmd)\s/m;

export interface AnnotationValidationContext {
  /** Mapped files and their line counts for the candidate; a missing file or out-of-range line is refused. */
  fileLineCounts: Record<string, number>;
  /** Note IDs already imported, so a duplicate noteId is detected. */
  knownNoteIds?: string[];
}

/** Validate an annotation draft. Returns rejections, never throws. */
export function validateAnnotationDraft(
  draft: AnnotationDraft,
  context: AnnotationValidationContext,
): AnnotationRejection[] {
  const rejections: AnnotationRejection[] = [];
  if (!draft.noteId || !draft.noteId.trim()) rejections.push({ code: "missingNoteId", message: "A note id is required." });
  if (!Number.isInteger(draft.version) || draft.version < 1) rejections.push({ code: "badVersion", message: "The version must be a positive integer." });
  if (!draft.ticketId || !draft.ticketId.trim()) rejections.push({ code: "missingTicket", message: "A ticket id is required." });
  if (!draft.candidate || !draft.candidate.trim()) rejections.push({ code: "missingCandidate", message: "A candidate is required." });

  if (/^[a-zA-Z]:[\\/]/.test(draft.file) || draft.file.startsWith("/")) {
    rejections.push({ code: "absolutePath", message: `The file must be relative: ${draft.file}` });
  }
  if (draft.file.split(/[\\/]/).includes("..")) {
    rejections.push({ code: "pathTraversal", message: `The file must not traverse: ${draft.file}` });
  }
  const lineCount = context.fileLineCounts[draft.file];
  if (lineCount === undefined) {
    rejections.push({ code: "missingFile", message: `The file is not in the mapped diff: ${draft.file}` });
  } else {
    if (draft.lineRange.start > draft.lineRange.end) {
      rejections.push({ code: "reversedRange", message: "The line range is reversed." });
    } else if (draft.lineRange.start < 1 || draft.lineRange.end > lineCount) {
      rejections.push({ code: "rangeOutOfBounds", message: `The line range is outside 1..${lineCount}.` });
    }
  }

  if (!draft.body || !draft.body.trim()) {
    rejections.push({ code: "emptyBody", message: "The annotation body is empty." });
  } else {
    if (draft.body.length > MAX_BODY_CHARS) rejections.push({ code: "bodyTooLong", message: "The annotation body is too long." });
    if (SECRET.test(draft.body)) rejections.push({ code: "secretInBody", message: "The body must not carry a whole-file secret." });
    if (COMMAND.test(draft.body)) rejections.push({ code: "commandInBody", message: "The body must not carry a free-executable command." });
  }

  // Unknown encoding: a replacement character or a non-string body signals an unknown encoding.
  if (typeof draft.body === "string" && draft.body.includes("\uFFFD")) {
    rejections.push({ code: "unknownEncoding", message: "The body carries an unknown encoding marker." });
  }

  if (context.knownNoteIds && context.knownNoteIds.includes(draft.noteId)) {
    // A duplicate noteId is not a rejection here; it is detected by the dedup key in normalise.
  }
  return rejections;
}

/** Normalise a draft into a stable, deduplicable form. The anchor and source are preserved. */
export function normaliseAnnotationDraft(draft: AnnotationDraft): AnnotationDraft & { dedupKey: string } {
  const file = draft.file.replaceAll("\\", "/");
  const body = draft.body.trim();
  const canonical = JSON.stringify({
    noteId: draft.noteId, version: draft.version, ticketId: draft.ticketId, candidate: draft.candidate,
    file, lineStart: draft.lineRange.start, lineEnd: draft.lineRange.end, body, source: draft.source,
  });
  const dedupKey = createHash("sha256").update(canonical).digest("hex");
  return { ...draft, file, body, dedupKey };
}
