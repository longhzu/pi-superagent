import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ReviewDescription } from "@superagent/contracts";
import { buildManualOpenPlan } from "./review-manual-open.js";

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
const BASE = "c".repeat(40);

const committed = (): ReviewDescription => ({
  projectId: "demo", itemId: "W-1", ticketId: "T-1", hostId: "host-1", workspaceId: "我的 工作区",
  baseCommit: BASE, finalHead: HEAD, finalTree: TREE, candidateKind: "committed",
  files: [{ path: "src/我的 文件.txt", lineStart: 1, lineEnd: 5 }],
});

describe("manual open plan (P2-006)", () => {
  it("produces a read-only description and copyable steps", () => {
    const plan = buildManualOpenPlan(committed());
    assert.ok(plan.description.includes("T-1"));
    assert.ok(plan.description.includes(HEAD.slice(0, 12)));
    assert.ok(plan.steps.length >= 3);
    assert.equal(plan.candidateLabel, `T-1 @ ${HEAD.slice(0, 12)}`);
  });

  it("never builds a shell string: paths with spaces and CJK stay display-only", () => {
    const plan = buildManualOpenPlan(committed());
    // No shell metacharacters are introduced by the plan builder.
    assert.ok(!/[;&|`$]/.test(plan.directoryReference));
    assert.ok(plan.directoryReference.includes("我的 工作区"), "the CJK/space path is a display reference");
    // The file path appears verbatim in the description, not quoted into a command.
    assert.ok(plan.description.includes("src/我的 文件.txt"));
  });

  it("an uncommitted candidate omits the tree and says so", () => {
    const fingerprint = "d".repeat(64);
    const uncommitted: ReviewDescription = {
      ...committed(), candidateKind: "uncommitted", finalTree: null,
      baseTree: TREE, workspaceFingerprint: fingerprint,
    };
    const plan = buildManualOpenPlan(uncommitted);
    assert.ok(plan.description.includes("未提交候选"));
    assert.ok(plan.description.includes(`workspace fingerprint ${fingerprint}`));
    assert.ok(plan.description.includes(`base tree ${TREE.slice(0, 12)}`));
    assert.ok(plan.steps.some((s) => s.includes(`工作区指纹 ${fingerprint.slice(0, 12)}`)));
    assert.ok(plan.candidateLabel.includes(`fp ${fingerprint.slice(0, 12)}`));
  });

  it("carries no secret in the copied content", () => {
    const plan = buildManualOpenPlan(committed());
    const all = `${plan.description}\n${plan.steps.join("\n")}\n${plan.directoryReference}`;
    assert.ok(!/secret|password|api[_-]?key|bearer/i.test(all));
  });
});
