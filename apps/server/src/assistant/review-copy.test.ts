import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createReviewCopy, cleanupReviewCopy } from "./review-copy.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function gitRepo() {
  const directory = mkdtempSync(join(tmpdir(), "pi-review-src-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, "src", "a.txt"), "a\n");
  execFileSync("git", ["init"], { cwd: directory });
  execFileSync("git", ["config", "user.name", "T"], { cwd: directory });
  execFileSync("git", ["config", "user.email", "t@localhost"], { cwd: directory });
  execFileSync("git", ["add", "src"], { cwd: directory });
  execFileSync("git", ["commit", "-m", "base"], { cwd: directory });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim();
  const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: directory, encoding: "utf8" }).trim();
  return { directory, head, tree };
}

describe("review copy (P2-004)", () => {
  it("materialises a copy whose commit and tree match the frozen evidence", () => {
    const { directory, head, tree } = gitRepo();
    const tempRoot = mkdtempSync(join(tmpdir(), "pi-review-copy-"));
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }));
    const result = createReviewCopy({ sourcePath: directory, finalHead: head, finalTree: tree, tempRoot });
    assert.equal(result.ok, true, `expected ok, got ${result.reason}`);
    assert.equal(result.commit, head);
    assert.equal(result.tree, tree);
    assert.ok(result.fileDigest && result.fileDigest.length === 64);
    cleanupReviewCopy(result, tempRoot);
  });

  it("rejects a tree mismatch", () => {
    const { directory, head } = gitRepo();
    const result = createReviewCopy({ sourcePath: directory, finalHead: head, finalTree: "f".repeat(40) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "tree_mismatch");
  });

  it("rejects a commit mismatch", () => {
    const { directory, tree } = gitRepo();
    const result = createReviewCopy({ sourcePath: directory, finalHead: "a".repeat(40), finalTree: tree });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "commit_mismatch");
  });

  it("rejects path overlap with the Pi workspace", () => {
    const { directory, head, tree } = gitRepo();
    // A review path inside the workspace root overlaps.
    const tempRoot = mkdtempSync(join(tmpdir(), "pi-review-copy-overlap-"));
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }));
    const result = createReviewCopy({ sourcePath: directory, finalHead: head, finalTree: tree, piWorkspacePath: tempRoot, tempRoot });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_overlap");
  });

  it("rejects an aliased workspace path that overlaps through a junction or symlink", () => {
    const { directory, head, tree } = gitRepo();
    const tempRoot = mkdtempSync(join(tmpdir(), "pi-review-copy-alias-"));
    const alias = join(dirname(tempRoot), `workspace-alias-${process.pid}-${Date.now()}`);
    symlinkSync(tempRoot, alias, process.platform === "win32" ? "junction" : "dir");
    cleanups.push(() => {
      rmSync(alias, { recursive: true, force: true });
      rmSync(tempRoot, { recursive: true, force: true });
    });
    const result = createReviewCopy({
      sourcePath: directory, finalHead: head, finalTree: tree,
      tempRoot, piWorkspacePath: alias,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_overlap");
  });

  it("rejects a tracked symlink instead of materialising an escaping review entry", () => {
    const { directory } = gitRepo();
    const targetHash = execFileSync(
      "git", ["hash-object", "-w", "--stdin"],
      { cwd: directory, encoding: "utf8", input: "../outside-secret" },
    ).trim();
    execFileSync(
      "git", ["update-index", "--add", "--cacheinfo", `120000,${targetHash},src/escape`],
      { cwd: directory },
    );
    execFileSync("git", ["commit", "-m", "add symlink"], { cwd: directory });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: directory, encoding: "utf8" }).trim();
    const result = createReviewCopy({ sourcePath: directory, finalHead: head, finalTree: tree });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "symlink_escape");
  });

  it("rejects a missing source", () => {
    const result = createReviewCopy({ sourcePath: join(tmpdir(), "pi-review-missing"), finalHead: "a".repeat(40), finalTree: "b".repeat(40) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "source_not_found");
  });

  it("cleanup touches only the explicit temporary root", () => {
    const { directory, head, tree } = gitRepo();
    const tempRoot = mkdtempSync(join(tmpdir(), "pi-review-copy-cleanup-"));
    cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }));
    const result = createReviewCopy({ sourcePath: directory, finalHead: head, finalTree: tree, tempRoot });
    assert.equal(result.ok, true);
    cleanupReviewCopy(result, tempRoot);
    assert.equal(require("node:fs").existsSync(tempRoot), false);
    // The source repository is untouched.
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim(), head);
  });
});
