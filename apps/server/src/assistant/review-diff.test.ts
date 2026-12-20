import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { committedReviewDiff, uncommittedReviewDiff, workspaceFingerprint } from "./review-diff.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function gitRepo() {
  const directory = mkdtempSync(join(tmpdir(), "pi-review-diff-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" });
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, "src", "a.txt"), "a\n");
  git(["init"]);
  git(["config", "user.name", "T"]);
  git(["config", "user.email", "t@localhost"]);
  git(["add", "src"]);
  git(["commit", "-m", "base"]);
  const base = git(["rev-parse", "HEAD"]).trim();
  return { directory, git, base };
}

describe("review diff (P2-005)", () => {
  it("covers the full committed tree diff and matches git diff-tree", () => {
    const { directory, git, base } = gitRepo();
    writeFileSync(join(directory, "src", "b.txt"), "b\n");
    git(["add", "src"]);
    git(["commit", "-m", "add b"]);
    const head = git(["rev-parse", "HEAD"]).trim();
    const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const diff = committedReviewDiff(directory, base, head, tree);
    assert.equal(diff.complete, true);
    assert.ok(diff.files.some((f) => f.path === "src/b.txt" && f.changeType === "added"));
    // Independent git diff-tree agreement.
    const independent = git(["diff-tree", "-r", "--name-only", base, head]).trim().split("\n").filter(Boolean);
    assert.deepEqual(diff.files.map((f) => f.path).sort(), independent.sort());
  });

  it("a clean committed tree reports no drift", () => {
    const { directory, git, base } = gitRepo();
    const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const diff = committedReviewDiff(directory, base, base, tree);
    assert.equal(diff.complete, true);
    assert.equal(diff.files.length, 0);
  });

  it("marks a binary file as binary without fake line numbers", () => {
    const { directory, git, base } = gitRepo();
    writeFileSync(join(directory, "bin.dat"), Buffer.from([0, 1, 2, 0]));
    git(["add", "bin.dat"]);
    git(["commit", "-m", "add binary"]);
    const head = git(["rev-parse", "HEAD"]).trim();
    const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const diff = committedReviewDiff(directory, base, head, tree);
    const bin = diff.files.find((f) => f.path === "bin.dat");
    assert.ok(bin);
    assert.equal(bin!.binary, true);
    assert.equal(bin!.lineStart, null);
  });

  it("an uncommitted diff binds the base tree and covers staged + unstaged together", () => {
    const { directory, git } = gitRepo();
    // Staged change.
    writeFileSync(join(directory, "src", "staged.txt"), "staged\n");
    git(["add", "src/staged.txt"]);
    // Unstaged change.
    writeFileSync(join(directory, "src", "unstaged.txt"), "unstaged\n");
    const baseTree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const diff = uncommittedReviewDiff(directory, baseTree);
    assert.equal(diff.kind, "uncommitted");
    assert.equal(diff.baseTree, baseTree);
    assert.equal(diff.workspaceFingerprint.length, 64);
    const paths = diff.files.map((f) => f.path).sort();
    assert.ok(paths.includes("src/staged.txt"), "the staged file is covered");
    assert.ok(paths.includes("src/unstaged.txt"), "the unstaged file is covered");
  });

  it("an uncommitted diff includes renames and marks untracked binaries without line numbers", () => {
    const { directory, git } = gitRepo();
    git(["mv", "src/a.txt", "src/renamed.txt"]);
    writeFileSync(join(directory, "truth.bin"), Buffer.from([0, 1, 2, 0]));
    const baseTree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const diff = uncommittedReviewDiff(directory, baseTree);
    assert.ok(diff.files.some((file) => file.changeType === "renamed" && file.path === "src/renamed.txt"));
    const binary = diff.files.find((file) => file.path === "truth.bin");
    assert.ok(binary);
    assert.equal(binary!.binary, true);
    assert.equal(binary!.lineStart, null);
  });

  it("a rename is reported as a rename, not a delete plus add", () => {
    const { directory, git, base } = gitRepo();
    git(["mv", "src/a.txt", "src/c.txt"]);
    git(["commit", "-m", "rename"]);
    const head = git(["rev-parse", "HEAD"]).trim();
    const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const diff = committedReviewDiff(directory, base, head, tree);
    assert.ok(diff.files.some((f) => f.changeType === "renamed" && f.path === "src/c.txt"));
  });

  it("the workspace fingerprint is stable for the same tree and changes with content", () => {
    const { directory, git } = gitRepo();
    const f1 = workspaceFingerprint(directory);
    const f2 = workspaceFingerprint(directory);
    assert.equal(f1, f2, "the same tree yields a stable fingerprint");
    writeFileSync(join(directory, "src", "a.txt"), "changed\n");
    assert.notEqual(workspaceFingerprint(directory), f1, "a content change yields a new fingerprint");
  });

  it("fingerprints staged and untracked content, not only status text", () => {
    const { directory, git } = gitRepo();
    writeFileSync(join(directory, "src", "a.txt"), "first version\n");
    git(["add", "src/a.txt"]);
    const loaded = workspaceFingerprint(directory);
    writeFileSync(join(directory, "src", "a.txt"), "other version\n"); // same status and length
    const unstagedDifferent = workspaceFingerprint(directory);
    assert.notEqual(unstagedDifferent, loaded, "same-length unstaged content changes the fingerprint");

    writeFileSync(join(directory, "notes.txt"), "alpha\n");
    const firstUntracked = workspaceFingerprint(directory);
    writeFileSync(join(directory, "notes.txt"), "omega\n");
    const secondUntracked = workspaceFingerprint(directory);
    assert.notEqual(secondUntracked, firstUntracked, "same-length untracked content changes the fingerprint");
  });

  it("still finds untracked files when repository configuration hides them from status", () => {
    const { directory, git } = gitRepo();
    git(["config", "status.showUntrackedFiles", "no"]);
    writeFileSync(join(directory, "hidden-new.txt"), "new\n");
    const before = workspaceFingerprint(directory);
    const baseTree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const diff = uncommittedReviewDiff(directory, baseTree);
    assert.ok(diff.files.some((file) => file.path === "hidden-new.txt"));
    writeFileSync(join(directory, "hidden-new.txt"), "changed\n");
    assert.notEqual(workspaceFingerprint(directory), before);
  });

  it("binds index-only changes even when the working file is restored to HEAD", () => {
    const { directory, git, base } = gitRepo();
    const baseTree = git(["rev-parse", "HEAD^{tree}"]).trim();
    writeFileSync(join(directory, "src", "a.txt"), "staged first\n");
    git(["add", "src/a.txt"]);
    writeFileSync(join(directory, "src", "a.txt"), "a\n");
    const first = workspaceFingerprint(directory);
    const firstDiff = uncommittedReviewDiff(directory, baseTree);
    assert.ok(firstDiff.files.some((file) => file.path === "src/a.txt"),
      "the staged view survives even though baseTree and the working file match");

    writeFileSync(join(directory, "src", "a.txt"), "staged second\n");
    git(["add", "src/a.txt"]);
    writeFileSync(join(directory, "src", "a.txt"), "a\n");
    const second = workspaceFingerprint(directory);
    const secondDiff = uncommittedReviewDiff(directory, baseTree);
    assert.notEqual(second, first, "different staged bytes produce different candidates");
    assert.ok(secondDiff.files.some((file) => file.path === "src/a.txt"));
    assert.equal(git(["rev-parse", "HEAD"]).trim(), base);
  });

  it("includes the HEAD commit, so two commits with an identical tree are distinct candidates", () => {
    const { directory, git } = gitRepo();
    const firstHead = git(["rev-parse", "HEAD"]).trim();
    const first = workspaceFingerprint(directory);
    git(["commit", "--allow-empty", "-m", "same tree, new commit"]);
    const secondHead = git(["rev-parse", "HEAD"]).trim();
    const second = workspaceFingerprint(directory);
    assert.notEqual(firstHead, secondHead);
    assert.equal(git(["rev-parse", "HEAD^{tree}"]).trim(), git(["rev-parse", `${firstHead}^{tree}`]).trim());
    assert.notEqual(second, first);
  });

  it("honors the user's autocrlf checkout semantics instead of reporting CRLF as dirty", () => {
    const home = mkdtempSync(join(tmpdir(), "pi-review-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, ".gitconfig"), "[core]\n\tautocrlf = true\n");
    const previousHome = process.env.HOME;
    const previousProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const { directory, git, base } = gitRepo();
      const baseTree = git(["rev-parse", `${base}^{tree}`]).trim();
      // Materialize the LF blob through Git itself so its stat cache matches a real checkout.
      rmSync(join(directory, "src", "a.txt"));
      git(["checkout", "--", "src/a.txt"]);
      assert.deepEqual(readFileSync(join(directory, "src", "a.txt")), Buffer.from("a\r\n"));
      assert.equal(git(["status", "--porcelain=v1"]).trim(), "");
      const diff = uncommittedReviewDiff(directory, baseTree);
      assert.deepEqual(diff.files, []);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
    }
  });

  it("ignores hostile inherited GIT_DIR/GIT_WORK_TREE variables", () => {
    const { directory } = gitRepo();
    const previousDir = process.env.GIT_DIR;
    const previousTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = join(tmpdir(), "not-this-repository");
    process.env.GIT_WORK_TREE = join(tmpdir(), "not-this-worktree");
    try {
      assert.equal(workspaceFingerprint(directory).length, 64);
    } finally {
      if (previousDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousDir;
      if (previousTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previousTree;
    }
  });
});
