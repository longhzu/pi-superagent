// P2-004: materialise a read-only review copy from Pi's frozen evidence (03-ATOMIC-TASKS.md P2-004).
// The copy lives in an isolated directory that does not overlap the Pi workspace; the commit, tree
// and file hashes are verified against the frozen evidence before the review starts.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitConfigEnv } from "../workspace/git.js";

export interface ReviewCopyResult {
  ok: boolean;
  reason: string | null;
  /** The isolated review directory; only this explicit temporary root is touched by cleanup. */
  reviewPath: string | null;
  commit: string | null;
  tree: string | null;
  /** File hash manifest of the materialised copy, for an independent comparison. */
  fileDigest: string | null;
}

export interface ReviewCopyInput {
  /** The source git repository holding the frozen evidence. */
  sourcePath: string;
  /** The frozen final head to materialise. */
  finalHead: string;
  /** The frozen final tree the copy must match. */
  finalTree: string;
  /** The Pi workspace root; the review directory must not overlap it. */
  piWorkspacePath?: string;
  /** An explicit temporary root for the review copy. */
  tempRoot?: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", [
    "--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "credential.helper=",
    "-c", "core.fsmonitor=false", ...args,
  ], { cwd, env: gitConfigEnv(), encoding: "utf8" }).trim();
}

function gitBuffer(cwd: string, args: string[]): Buffer {
  return execFileSync("git", [
    "--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "credential.helper=",
    "-c", "core.fsmonitor=false", ...args,
  ], { cwd, env: gitConfigEnv(), encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve the nearest existing ancestor so a not-yet-created review path is compared by its real parent. */
function canonicalPotentialPath(input: string): string {
  const absolute = resolve(input);
  const missing: string[] = [];
  let cursor = absolute;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(cursor.slice(parent.length).replace(/^[\\/]/, ""));
    cursor = parent;
  }
  let base = cursor;
  try { base = realpathSync(cursor); } catch { /* use the resolved ancestor when it cannot be read */ }
  return resolve(base, ...missing);
}

function pathsOverlap(a: string, b: string): boolean {
  const ca = canonicalPotentialPath(a);
  const cb = canonicalPotentialPath(b);
  return inside(ca, cb) || inside(cb, ca);
}

/** A stable digest over every tracked file's content, for an independent hash comparison. */
function trackedEntries(repoPath: string): Array<{ mode: string; stage: string; path: string }> {
  return gitBuffer(repoPath, ["ls-files", "-s", "-z"]).toString("utf8")
    .split("\0").filter(Boolean).map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode = "", , stage = ""] = entry.slice(0, tab).split(" ");
      return { mode, stage, path: entry.slice(tab + 1) };
    }).sort((a, b) => a.path.localeCompare(b.path));
}

function fileDigest(repoPath: string): string {
  const hash = createHash("sha256");
  for (const entry of trackedEntries(repoPath)) {
    if (entry.mode === "120000") throw Object.assign(new Error("symlink_in_review_copy"), { code: "symlink_escape" });
    if (entry.mode === "160000") throw Object.assign(new Error("submodule_in_review_copy"), { code: "submodule_unsupported" });
    if (entry.stage !== "0") throw Object.assign(new Error("unmerged_review_copy"), { code: "unmerged_index" });
    const bytes = readFileSync(join(repoPath, entry.path));
    hash.update(entry.path);
    hash.update("\0");
    hash.update(String(bytes.length));
    hash.update("\0");
    hash.update(bytes);
  }
  return hash.digest("hex");
}

export function createReviewCopy(input: ReviewCopyInput): ReviewCopyResult {
  const { sourcePath, finalHead, finalTree } = input;
  if (!existsSync(sourcePath)) {
    return { ok: false, reason: "source_not_found", reviewPath: null, commit: null, tree: null, fileDigest: null };
  }
  let sourceReal: string;
  try { sourceReal = realpathSync(sourcePath); } catch {
    return { ok: false, reason: "source_not_found", reviewPath: null, commit: null, tree: null, fileDigest: null };
  }
  // The review directory must not overlap the Pi workspace.
  const root = canonicalPotentialPath(input.tempRoot ?? mkdtempSync(join(tmpdir(), "pi-review-copy-")));
  const reviewPath = join(root, "review");
  if (input.piWorkspacePath && pathsOverlap(input.piWorkspacePath, reviewPath)) {
    return { ok: false, reason: "path_overlap", reviewPath: null, commit: null, tree: null, fileDigest: null };
  }
  if (input.tempRoot && pathsOverlap(sourceReal, reviewPath)) {
    return { ok: false, reason: "path_overlap", reviewPath: null, commit: null, tree: null, fileDigest: null };
  }
  mkdirSync(root, { recursive: true });
  try {
    // The frozen head must exist in the source before it can be materialised.
    try {
      git(sourceReal, ["rev-parse", "--verify", `${finalHead}^{commit}`]);
    } catch {
      return { ok: false, reason: "commit_mismatch", reviewPath: null, commit: null, tree: null, fileDigest: null };
    }
    // Clone the source at the frozen head into the isolated review directory.
    execFileSync("git", [
      "--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "credential.helper=",
      "-c", "core.fsmonitor=false", "clone", "--no-checkout", sourceReal, reviewPath,
    ], { encoding: "utf8", env: gitConfigEnv() });
    git(reviewPath, ["checkout", finalHead]);
    const commit = git(reviewPath, ["rev-parse", "HEAD"]);
    const tree = git(reviewPath, ["rev-parse", "HEAD^{tree}"]);
    if (commit !== finalHead) {
      return { ok: false, reason: "commit_mismatch", reviewPath, commit, tree, fileDigest: null };
    }
    if (tree !== finalTree) {
      return { ok: false, reason: "tree_mismatch", reviewPath, commit, tree, fileDigest: null };
    }
    // Reject tracked symlinks/submodules and every on-disk path that resolves outside this
    // freshly cloned review copy. `resolve().startsWith()` alone misses both boundaries and links.
    for (const entry of trackedEntries(reviewPath)) {
      if (entry.mode === "120000") return { ok: false, reason: "symlink_escape", reviewPath, commit, tree, fileDigest: null };
      if (entry.mode === "160000") return { ok: false, reason: "submodule_unsupported", reviewPath, commit, tree, fileDigest: null };
      if (!entry.path || entry.path.includes("\\") || entry.path.startsWith("/")
        || entry.path.split("/").some((part) => part === "" || part === "." || part === "..")) {
        return { ok: false, reason: "symlink_escape", reviewPath, commit, tree, fileDigest: null };
      }
      let cursor = resolve(reviewPath);
      for (const part of entry.path.split("/")) {
        cursor = join(cursor, part);
        if (!inside(reviewPath, cursor)) {
          return { ok: false, reason: "symlink_escape", reviewPath, commit, tree, fileDigest: null };
        }
        try {
          const stat = lstatSync(cursor);
          if (stat.isSymbolicLink()) {
            return { ok: false, reason: "symlink_escape", reviewPath, commit, tree, fileDigest: null };
          }
        } catch {
          return { ok: false, reason: "review_file_missing", reviewPath, commit, tree, fileDigest: null };
        }
      }
    }
    return { ok: true, reason: null, reviewPath, commit, tree, fileDigest: fileDigest(reviewPath) };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : null;
    const reason = code === "symlink_escape" || code === "submodule_unsupported" || code === "unmerged_index"
      ? code : error instanceof Error ? error.message : String(error);
    return { ok: false, reason, reviewPath, commit: null, tree: null, fileDigest: null };
  }
}

/** Cleanup touches only this run's explicit temporary root. */
export function cleanupReviewCopy(result: ReviewCopyResult, tempRoot?: string): void {
  if (!result.reviewPath || !tempRoot || !existsSync(tempRoot)) return;
  const rootReal = canonicalPotentialPath(tempRoot);
  const expectedReview = resolve(rootReal, "review");
  if (resolve(result.reviewPath) !== expectedReview) return;
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
