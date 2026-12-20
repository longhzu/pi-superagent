// P2-009: stale-annotation identification and re-location (03-ATOMIC-TASKS.md P2-009).
// After the candidate file/line content or tree changes, an old annotation is marked stale or
// unlocatable. Only when the same context is provable on the new diff does a new position appear,
// and the user confirms it; the original anchor and hash are never silently changed.

export type AnnotationAnchorState = "current" | "stale" | "unlocatable";

export interface AnchorCheckInput {
  file: string;
  lineStart: number;
  lineEnd: number;
  body: string;
  /** The content that was anchored in the old candidate (the original slice text). */
  originalContent: string;
  /** The new working-tree content of the file, or null when the file is gone or binary. */
  newContent: string | null;
  /** Whether the file is binary in the new candidate. */
  binary?: boolean;
}

export interface AnchorCheckResult {
  state: AnnotationAnchorState;
  /** The proven new position, present only when the same context is provable. */
  relocatedLineStart: number | null;
  relocatedLineEnd: number | null;
  /** Why the anchor is not current, for the user to act on. */
  reason: string | null;
  /** True when multiple candidate positions exist and the user must choose. */
  multipleCandidates: boolean;
}

/** Check an annotation anchor against the new candidate content. */
export function checkAnnotationAnchor(input: AnchorCheckInput): AnchorCheckResult {
  // A binary or missing file cannot carry a line anchor.
  if (input.binary || input.newContent === null) {
    return { state: "unlocatable", relocatedLineStart: null, relocatedLineEnd: null, reason: "file_binary_or_missing", multipleCandidates: false };
  }
  const newLines = input.newContent.split("\n");
  const originalSlice = input.originalContent.split("\n");
  const spanLength = input.lineEnd - input.lineStart + 1;

  // The same content still sits at the original position -> current.
  const atOriginal = newLines.slice(input.lineStart - 1, input.lineEnd);
  if (atOriginal.length === spanLength && atOriginal.join("\n") === input.originalContent) {
    return { state: "current", relocatedLineStart: input.lineStart, relocatedLineEnd: input.lineEnd, reason: null, multipleCandidates: false };
  }

  // Try to prove the same context elsewhere: an exact, single match produces a new position.
  const matches: Array<{ start: number; end: number }> = [];
  for (let start = 1; start + spanLength - 1 <= newLines.length; start += 1) {
    const window = newLines.slice(start - 1, start - 1 + spanLength);
    if (window.length === spanLength && window.join("\n") === input.originalContent) {
      matches.push({ start, end: start + spanLength - 1 });
    }
  }
  if (matches.length === 1) {
    return { state: "stale", relocatedLineStart: matches[0]!.start, relocatedLineEnd: matches[0]!.end, reason: "content_shifted", multipleCandidates: false };
  }
  if (matches.length > 1) {
    return { state: "stale", relocatedLineStart: null, relocatedLineEnd: null, reason: "multiple_candidates", multipleCandidates: true };
  }
  // No provable context: the annotation is unlocatable and the user must re-annotate.
  return { state: "unlocatable", relocatedLineStart: null, relocatedLineEnd: null, reason: "context_lost", multipleCandidates: false };
}
