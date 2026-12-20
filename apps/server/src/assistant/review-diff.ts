// P2-005: complete review diff for committed and uncommitted candidates (03-ATOMIC-TASKS.md P2-005).
// A committed candidate covers the full baseCommit..finalHead tree diff; an uncommitted candidate
// binds its base tree, a content-bearing workspace fingerprint and the full changed-file list.
// Never only the unstaged diff, never a branch move, never fake line numbers for binaries.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { gitConfigEnv } from "../workspace/git.js";

export interface ReviewDiffFile {
  path: string;
  changeType: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  /** Inclusive line range for a text file; null for a binary or a whole-file change. */
  lineStart: number | null;
  lineEnd: number | null;
}

export interface CommittedReviewDiff {
  kind: "committed";
  baseCommit: string;
  finalHead: string;
  finalTree: string;
  complete: boolean;
  files: ReviewDiffFile[];
}

export interface UncommittedReviewDiff {
  kind: "uncommitted";
  baseTree: string;
  workspaceFingerprint: string;
  complete: boolean;
  files: ReviewDiffFile[];
}

export type ReviewDiff = CommittedReviewDiff | UncommittedReviewDiff;

interface NameStatusEntry {
  path: string;
  oldPath: string | null;
  changeType: ReviewDiffFile["changeType"];
}

function gitBuffer(cwd: string, args: string[], gitExecutable = "git"): Buffer {
  return execFileSync(gitExecutable, [
    "--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "credential.helper=",
    "-c", "diff.external=", "-c", "core.fsmonitor=false",
    "-c", "status.showUntrackedFiles=all", "-c", "submodule.ignore=none",
    ...args,
  ], {
    cwd, env: gitConfigEnv(), encoding: "buffer", maxBuffer: 64 * 1024 * 1024,
    windowsHide: true, timeout: 30_000,
  });
}

function gitText(cwd: string, args: string[], gitExecutable = "git"): string {
  return gitBuffer(cwd, args, gitExecutable).toString("utf8").trim();
}

/** Parse `--name-status -z`; rename/copy entries are followed by old and new paths. */
function parseNameStatus(raw: Buffer): NameStatusEntry[] {
  const parts = raw.toString("utf8").split("\0");
  const entries: NameStatusEntry[] = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = parts[i++];
      const path = parts[i++];
      if (!oldPath || !path) throw new Error("Malformed git rename record.");
      entries.push({ path, oldPath, changeType: code === "R" ? "renamed" : "added" });
    } else {
      const path = parts[i++];
      if (!path) throw new Error("Malformed git path record.");
      entries.push({
        path, oldPath: null,
        changeType: code === "A" ? "added" : code === "D" ? "deleted" : "modified",
      });
    }
  }
  return entries;
}

/** Parse `--numstat -z` into binary flags. Rename records use two extra NUL paths. */
function parseBinaryFlags(raw: Buffer): Map<string, boolean> {
  const parts = raw.toString("utf8").split("\0");
  const flags = new Map<string, boolean>();
  for (let i = 0; i < parts.length;) {
    const record = parts[i++];
    if (!record) continue;
    const firstTab = record.indexOf("\t");
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new Error("Malformed git numstat record.");
    const added = record.slice(0, firstTab);
    const deleted = record.slice(firstTab + 1, secondTab);
    let path = record.slice(secondTab + 1);
    if (path === "") {
      i += 1; // old path
      path = parts[i++] ?? "";
    }
    if (path) flags.set(path, added === "-" && deleted === "-");
  }
  return flags;
}

function inspectBlob(repoPath: string, revision: string, path: string, gitExecutable = "git"): boolean {
  try {
    const bytes = gitBuffer(repoPath, ["show", `${revision}:${path}`], gitExecutable);
    return bytes.subarray(0, 8000).includes(0);
  } catch {
    return false;
  }
}

/** The full tree diff between two commits, matching `git diff-tree` independently. */
export function committedReviewDiff(
  repoPath: string,
  baseCommit: string,
  finalHead: string,
  finalTree: string,
  gitExecutable = "git",
): CommittedReviewDiff {
  const names = parseNameStatus(gitBuffer(repoPath, [
    "diff-tree", "-r", "-M", "--name-status", "-z", baseCommit, finalHead,
  ], gitExecutable));
  const binary = parseBinaryFlags(gitBuffer(repoPath, [
    "diff-tree", "-r", "-M", "--numstat", "-z", baseCommit, finalHead,
  ], gitExecutable));
  const files = names.map((entry): ReviewDiffFile => ({
    path: entry.path,
    changeType: entry.changeType,
    binary: binary.get(entry.path) ?? inspectBlob(
      repoPath, entry.changeType === "deleted" ? baseCommit : finalHead, entry.path, gitExecutable,
    ),
    lineStart: null,
    lineEnd: null,
  }));
  const tree = gitText(repoPath, ["rev-parse", `${finalHead}^{tree}`], gitExecutable);
  return { kind: "committed", baseCommit, finalHead, finalTree, complete: tree === finalTree, files };
}

function listUntracked(repoPath: string, gitExecutable = "git"): string[] {
  return gitBuffer(repoPath, [
    "ls-files", "--others", "--exclude-standard", "-z",
  ], gitExecutable).toString("utf8").split("\0").filter(Boolean).sort();
}

function hashWorkingPath(hash: ReturnType<typeof createHash>, repoPath: string, file: string): void {
  const absolute = join(repoPath, file);
  const stat = lstatSync(absolute);
  hash.update("\0path\0");
  hash.update(file);
  if (stat.isSymbolicLink()) {
    hash.update("\0symlink\0");
    hash.update(readlinkSync(absolute));
    return;
  }
  if (!stat.isFile()) {
    hash.update("\0other\0");
    hash.update(String(stat.mode));
    return;
  }
  hash.update("\0file\0");
  hash.update(String(stat.size));
  hash.update("\0");
  const fd = openSync(absolute, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead > 0) hash.update(chunk.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(fd);
  }
}

/**
 * A stable fingerprint over HEAD, staged/unstaged status, full binary diffs and every untracked
 * file's bytes. Two workspaces with the same status text but different contents therefore differ.
 */
export function workspaceFingerprint(repoPath: string, gitExecutable = "git"): string {
  const hash = createHash("sha256");
  hash.update("pi-workspace-v3\0");
  // Commit identity, tree and index entries are all bound. Hashing the index entries separates
  // staged content even when the working file has been reverted to the same bytes as HEAD.
  hash.update(gitText(repoPath, ["rev-parse", "HEAD"], gitExecutable));
  hash.update("\0head-tree\0");
  hash.update(gitText(repoPath, ["rev-parse", "HEAD^{tree}"], gitExecutable));
  hash.update("\0index\0");
  hash.update(gitBuffer(repoPath, ["ls-files", "--stage", "-z"], gitExecutable));
  hash.update("\0status\0");
  hash.update(gitBuffer(repoPath, [
    "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none",
  ], gitExecutable));
  hash.update("\0tracked-diff\0");
  hash.update(gitBuffer(repoPath, [
    "diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv",
    "--find-renames", "--ignore-submodules=none", "HEAD", "--",
  ], gitExecutable));
  hash.update("\0untracked\0");
  for (const file of listUntracked(repoPath, gitExecutable)) hashWorkingPath(hash, repoPath, file);
  return hash.digest("hex");
}

function workingEntryBinary(repoPath: string, file: string): boolean {
  try {
    const stat = lstatSync(join(repoPath, file));
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const fd = openSync(join(repoPath, file), "r");
    try {
      const bytes = Buffer.alloc(8000);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      return bytes.subarray(0, count).includes(0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Full diff from the bound base tree to the current working tree (tracked + untracked). */
export function uncommittedReviewDiff(
  repoPath: string,
  baseTree: string,
  gitExecutable = "git",
): UncommittedReviewDiff {
  const resolvedBase = gitText(repoPath, ["rev-parse", `${baseTree}^{tree}`], gitExecutable);
  if (resolvedBase !== baseTree) throw new Error("Uncommitted review requires an exact base tree hash.");
  const workingNames = parseNameStatus(gitBuffer(repoPath, [
    "diff", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=none", baseTree, "--",
  ], gitExecutable));
  const stagedNames = parseNameStatus(gitBuffer(repoPath, [
    "diff", "--cached", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=none", baseTree, "--",
  ], gitExecutable));
  // The worktree view normally already reflects the index. A staged file can nevertheless differ
  // from both baseTree and the current file (for example the working file was restored to HEAD),
  // so merge both views and keep the current working status when the same path appears twice.
  const namesByPath = new Map<string, NameStatusEntry>();
  for (const entry of stagedNames) namesByPath.set(entry.path, entry);
  for (const entry of workingNames) namesByPath.set(entry.path, entry);
  const names = [...namesByPath.values()];
  const workingBinary = parseBinaryFlags(gitBuffer(repoPath, [
    "diff", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=none", baseTree, "--",
  ], gitExecutable));
  const stagedBinary = parseBinaryFlags(gitBuffer(repoPath, [
    "diff", "--cached", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=none", baseTree, "--",
  ], gitExecutable));
  const seen = new Set(names.map((entry) => entry.path));
  const files: ReviewDiffFile[] = names.map((entry) => ({
    path: entry.path,
    changeType: entry.changeType,
    binary: workingBinary.get(entry.path) ?? stagedBinary.get(entry.path) ?? false,
    lineStart: null,
    lineEnd: null,
  }));
  for (const path of listUntracked(repoPath, gitExecutable)) {
    if (seen.has(path)) continue;
    files.push({
      path, changeType: "added", binary: workingEntryBinary(repoPath, path),
      lineStart: null, lineEnd: null,
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    kind: "uncommitted", baseTree,
    workspaceFingerprint: workspaceFingerprint(repoPath, gitExecutable), complete: true, files,
  };
}
