import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import {
  createProtectedWorkspaceSnapshot,
  findProtectedWorkspaceViolations,
} from "./workspace-policy.js";

describe("workspace mutation policy", () => {
  it("allows changes only beneath approved roots", () => {
    const root = mkdtempSync(path.join(tmpdir(), "superagent-workspace-policy-"));
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, "src", "allowed.txt"), "before\n");
    writeFileSync(path.join(root, "docs", "protected.txt"), "protected\n");
    const snapshot = createProtectedWorkspaceSnapshot(root, ["src"]);

    writeFileSync(path.join(root, "src", "allowed.txt"), "after\n");
    assert.deepEqual(findProtectedWorkspaceViolations(snapshot), []);

    writeFileSync(path.join(root, "docs", "protected.txt"), "changed\n");
    writeFileSync(path.join(root, "outside.txt"), "added\n");
    assert.deepEqual(findProtectedWorkspaceViolations(snapshot), [
      "ADDED outside.txt",
      "MODIFIED docs/protected.txt",
    ]);
    rmSync(root, { recursive: true, force: true });
  });

  it("detects deletion and rejects escaping roots", () => {
    const root = mkdtempSync(path.join(tmpdir(), "superagent-workspace-policy-"));
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "protected.txt"), "protected\n");
    const snapshot = createProtectedWorkspaceSnapshot(root, ["src"]);
    rmSync(path.join(root, "protected.txt"));
    assert.deepEqual(findProtectedWorkspaceViolations(snapshot), ["DELETED protected.txt"]);
    assert.throws(() => createProtectedWorkspaceSnapshot(root, ["../escape"]), /unsafe/);
    rmSync(root, { recursive: true, force: true });
  });
});
