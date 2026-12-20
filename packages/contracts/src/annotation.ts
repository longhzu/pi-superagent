// P2-007 shared DTOs: traceable annotation draft (03-ATOMIC-TASKS.md P2-007).
// Transport contract only: the body is untrusted input; no absolute host path, no whole-file secret,
// no hidden reasoning, no free-executable command.

/** An inclusive line range inside a mapped file. */
export interface AnnotationLineRange {
  start: number;
  end: number;
}

/** A traceable annotation draft. The original anchor and source are always preserved. */
export interface AnnotationDraft {
  noteId: string;
  /** Monotonic draft version; an edited body bumps it, the original anchor stays. */
  version: number;
  ticketId: string;
  /** The candidate final head the annotation is anchored to. */
  candidate: string;
  /** Repo-relative file path; never an absolute host path. */
  file: string;
  lineRange: AnnotationLineRange;
  /** Untrusted annotation text. */
  body: string;
  /** Where the annotation came from (e.g. arca-manual, arca-import). */
  source: string;
  createdAt: string;
}

/** Validation failures for an annotation draft. */
export interface AnnotationRejection {
  code:
    | "missingNoteId"
    | "badVersion"
    | "missingTicket"
    | "missingCandidate"
    | "absolutePath"
    | "pathTraversal"
    | "missingFile"
    | "emptyBody"
    | "bodyTooLong"
    | "reversedRange"
    | "rangeOutOfBounds"
    | "unknownEncoding"
    | "secretInBody"
    | "commandInBody";
  message: string;
}
