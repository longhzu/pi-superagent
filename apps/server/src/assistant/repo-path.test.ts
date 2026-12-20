import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { normalizeRepoIdentity, mapPathUnderRoot, sameCommit, repoIdEqualsIgnoreCase } from "./repo-path.js";

const winIdentity = normalizeRepoIdentity({ registeredRoot: "C:\\Repos\\My App", hostId: "win-host" });
const linIdentity = normalizeRepoIdentity({ registeredRoot: "/repos/my app", hostId: "lin-host" });

describe("repository identity and safe paths (P2-015)", () => {
  it("derives a normalized repository id, not a same-name guess", () => {
    assert.ok(winIdentity.repoId.startsWith("repo:win-host:"));
    assert.ok(!winIdentity.repoId.endsWith("My App"), "the id is not a bare directory name");
    // Two different roots with the same directory name are different repositories.
    const a = normalizeRepoIdentity({ registeredRoot: "C:\\Repos\\App", hostId: "h" });
    const b = normalizeRepoIdentity({ registeredRoot: "D:\\Other\\App", hostId: "h" });
    assert.notEqual(a.repoId, b.repoId);
  });

  it("maps a contained Windows path under the root", () => {
    const result = mapPathUnderRoot(winIdentity, "src\\a.txt", "win32");
    assert.equal(result.ok, true);
    assert.ok(result.path);
  });

  it("maps a contained Linux path under the root", () => {
    const result = mapPathUnderRoot(linIdentity, "src/a.txt", "linux");
    assert.equal(result.ok, true);
    assert.ok(result.path);
  });

  it("handles drive-letter case and CJK/spaces in the root", () => {
    const upper = normalizeRepoIdentity({ registeredRoot: "C:\\REPOS\\MY APP", hostId: "h" });
    const result = mapPathUnderRoot(upper, "src/a.txt", "win32");
    assert.equal(result.ok, true);
    const cjk = normalizeRepoIdentity({ registeredRoot: "C:\\仓库\\中文", hostId: "h" });
    assert.equal(mapPathUnderRoot(cjk, "src/文件.txt", "win32").ok, true);
  });

  it("refuses a UNC and a device path", () => {
    assert.equal(mapPathUnderRoot(winIdentity, "\\\\server\\share\\a.txt", "win32").reason, "unc_or_device_path");
    assert.equal(mapPathUnderRoot(winIdentity, "\\\\?\\C:\\Repos\\My App\\a.txt", "win32").reason, "unc_or_device_path");
    assert.equal(mapPathUnderRoot(winIdentity, "src/NUL.txt", "win32").reason, "unc_or_device_path");
    assert.equal(mapPathUnderRoot(winIdentity, "src\\CON", "win32").reason, "unc_or_device_path");
  });

  it("does not mix Windows and POSIX path semantics", () => {
    assert.equal(mapPathUnderRoot(linIdentity, "src\\a.txt", "linux").reason, "platform_mismatch");
    assert.equal(mapPathUnderRoot(winIdentity, "/repos/my app/a.txt", "linux").reason, "platform_mismatch");
  });

  it("refuses a symlink or junction that escapes a real registered root", () => {
    const base = mkdtempSync(join(tmpdir(), "pi-repo-path-"));
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "do not expose\n");
    const link = join(root, "escape");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    try {
      const platform = process.platform === "win32" ? "win32" : "linux";
      const identity = normalizeRepoIdentity({ registeredRoot: root, hostId: "host" });
      const result = mapPathUnderRoot(identity, join("escape", "secret.txt"), platform);
      assert.equal(result.ok, false);
      assert.equal(result.reason, "symlink_escape");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses a path that climbs above the root with ..", () => {
    assert.equal(mapPathUnderRoot(winIdentity, "..\\secret.txt", "win32").reason, "path_traversal");
    assert.equal(mapPathUnderRoot(linIdentity, "../secret.txt", "linux").reason, "path_traversal");
  });

  it("refuses an absolute path outside the root", () => {
    assert.equal(mapPathUnderRoot(winIdentity, "C:\\Other\\a.txt", "win32").reason, "outside_root");
    assert.equal(mapPathUnderRoot(linIdentity, "/etc/passwd", "linux").reason, "outside_root");
  });

  it("refuses an empty path", () => {
    assert.equal(mapPathUnderRoot(winIdentity, "", "win32").reason, "empty_path");
  });

  it("allows a contained absolute path inside the root", () => {
    const result = mapPathUnderRoot(winIdentity, "C:\\Repos\\My App\\src\\a.txt", "win32");
    assert.equal(result.ok, true);
  });

  it("treats case-insensitive ids as equal for display but commits by exact hash", () => {
    assert.equal(repoIdEqualsIgnoreCase("REPO:H:/X", "repo:h:/x"), true);
    assert.equal(sameCommit("a".repeat(40), "a".repeat(40)), true);
    assert.equal(sameCommit("a".repeat(40), "b".repeat(40)), false);
    // Case-insensitivity never merges two different commits.
    assert.equal(sameCommit("A".repeat(40), "a".repeat(40)), false);
  });
});
