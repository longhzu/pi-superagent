// P2-002 shared DTOs: review description and version mapping (03-ATOMIC-TASKS.md P2-002).
// Transport contract only: no absolute local path, no arbitrary shell argument, no access credential.

/** Whether a review candidate is a clean committed candidate or an uncommitted working copy. */
export const REVIEW_CANDIDATE_KINDS = ["committed", "uncommitted"] as const;
export type ReviewCandidateKind = (typeof REVIEW_CANDIDATE_KINDS)[number];

/** A file-relative path and an optional line range inside the review candidate. */
export interface ReviewFileRef {
  /** Repo-relative path; never an absolute local path. */
  path: string;
  /** An optional inclusive line range for a line annotation. */
  lineStart?: number | null;
  lineEnd?: number | null;
}

/** The frozen review description. Every field is a committed fact or a stable identifier. */
export interface ReviewDescription {
  projectId: string;
  itemId: string;
  ticketId: string;
  hostId: string;
  workspaceId: string;
  /** The committed base commit (40/64 hex), never a branch name. */
  baseCommit: string;
  /** The committed final head (40/64 hex), never a branch name. */
  finalHead: string;
  /** The committed final tree (40/64 hex); may be null only for an uncommitted candidate. */
  finalTree: string | null;
  candidateKind: ReviewCandidateKind;
  /** Uncommitted-only bindings: the base tree, workspace fingerprint and file list. */
  baseTree?: string | null;
  workspaceFingerprint?: string | null;
  files: ReviewFileRef[];
}

/** Validation failures for a review description. */
export interface ReviewRejection {
  code:
    | "absolutePath"
    | "pathTraversal"
    | "shellArgument"
    | "credential"
    | "branchNameAsCommit"
    | "missingTree"
    | "missingWorkspaceBinding"
    | "crossProject"
    | "staleVersion"
    | "badHex";
  message: string;
}
