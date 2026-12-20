// P2-002: review-description validation (03-ATOMIC-TASKS.md P2-002).
// A browser DTO never carries an absolute local path, an arbitrary shell argument or a credential.
// commit/tree are committed facts (hex), never ambiguous branch names.

import type { ReviewDescription, ReviewRejection } from "@superagent/contracts";

const HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const SHELL_META = /[;&|`$<>]/;
const CREDENTIAL = /(?:secret|token|password|api[_-]?key|bearer)/i;

/** Validate a review description. Returns rejections, never throws. */
export function validateReviewDescription(
  input: ReviewDescription,
  context: { registeredProjectIds: string[]; currentFinalHead?: string } = { registeredProjectIds: [] },
): ReviewRejection[] {
  const rejections: ReviewRejection[] = [];

  // commit/tree are committed hex facts, never branch names.
  if (!HEX.test(input.baseCommit)) rejections.push({ code: "branchNameAsCommit", message: "baseCommit must be a 40/64 hex commit." });
  if (!HEX.test(input.finalHead)) rejections.push({ code: "branchNameAsCommit", message: "finalHead must be a 40/64 hex commit." });
  if (input.candidateKind === "committed" && (input.finalTree === null || !HEX.test(input.finalTree))) {
    rejections.push({ code: "missingTree", message: "A committed candidate must bind its final tree." });
  }
  if (input.candidateKind === "uncommitted") {
    if (input.finalTree !== null) {
      rejections.push({ code: "missingWorkspaceBinding", message: "An uncommitted candidate cannot bind an immutable final tree." });
    }
    if (!input.baseTree || !HEX.test(input.baseTree)
      || !input.workspaceFingerprint || !FINGERPRINT.test(input.workspaceFingerprint)) {
      rejections.push({
        code: "missingWorkspaceBinding",
        message: "An uncommitted candidate must bind its exact base tree and 64-character workspace fingerprint.",
      });
    }
  } else if (input.baseTree != null || input.workspaceFingerprint != null) {
    rejections.push({ code: "missingWorkspaceBinding", message: "A committed candidate cannot carry uncommitted-only bindings." });
  }

  // File paths are repo-relative: no absolute path, no traversal, no shell metadata, no credential.
  for (const file of input.files) {
    if (/^[a-zA-Z]:[\\/]/.test(file.path) || file.path.startsWith("/")) {
      rejections.push({ code: "absolutePath", message: `File path must be relative: ${file.path}` });
    }
    if (file.path.split(/[\\/]/).includes("..")) {
      rejections.push({ code: "pathTraversal", message: `File path must not traverse: ${file.path}` });
    }
    if (SHELL_META.test(file.path)) {
      rejections.push({ code: "shellArgument", message: `File path must not carry shell arguments: ${file.path}` });
    }
    if (CREDENTIAL.test(file.path)) {
      rejections.push({ code: "credential", message: `File path must not carry a credential: ${file.path}` });
    }
  }

  // Cross-project: the description must belong to a registered project.
  if (context.registeredProjectIds.length > 0 && !context.registeredProjectIds.includes(input.projectId)) {
    rejections.push({ code: "crossProject", message: `Project ${input.projectId} is not registered.` });
  }

  // Stale version: when a current final head is known, the description must bind it.
  if (context.currentFinalHead && input.finalHead !== context.currentFinalHead) {
    rejections.push({ code: "staleVersion", message: "The review description binds a stale candidate." });
  }

  return rejections;
}

/** Two descriptions describe the same review object when every identity field matches. */
export function sameReviewObject(a: ReviewDescription, b: ReviewDescription): boolean {
  const sameCommittedCandidate = a.projectId === b.projectId && a.itemId === b.itemId && a.ticketId === b.ticketId
    && a.hostId === b.hostId && a.workspaceId === b.workspaceId
    && a.baseCommit === b.baseCommit && a.finalHead === b.finalHead && a.finalTree === b.finalTree
    && a.candidateKind === b.candidateKind;
  if (!sameCommittedCandidate) return false;
  if (a.candidateKind === "committed") return true;
  return a.baseTree === b.baseTree
    && a.workspaceFingerprint === b.workspaceFingerprint
    && a.files.length === b.files.length
    && a.files.every((file, index) => file.path === b.files[index]?.path);
}
