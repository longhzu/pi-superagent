import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ProjectPolicy, TaskProposal } from "@superagent/contracts";
import { compileContract, isPathAllowed, normalizeRoot, PolicyError } from "./policy.js";

const project: ProjectPolicy = {
  id: "demo", name: "Demo", sourcePath: "C:/demo", policyVersion: "v1", allowedRoots: ["src", "tests"],
  commands: [{ id: "test", label: "Test", executable: "node", args: ["--test"], timeoutMs: 30000 }],
  activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
};
const proposal: TaskProposal = {
  goal: "Implement a narrowly scoped feature", audience: "Operators", includedScope: ["src"], excludedScope: ["deployment"],
  allowedRoots: ["src"], commandIds: ["test"], acceptance: [{ id: "A1", text: "Tests pass", required: true }],
  risks: [], ambiguities: [], steps: ["Implement", "Verify"],
};

describe("deterministic policy compiler", () => {
  it("uses fixed budgets and registered commands", () => {
    const contract = compileContract({ ticketId: "T-1", project, proposal, baseCommit: "a".repeat(40) });
    assert.equal(contract.budget.tokenLimit, 200000);
    assert.deepEqual(contract.budget.roleReservations, { Router: 20000, Worker: 150000, Reviewer: 30000 });
    assert.equal(contract.remoteWrite, false);
  });
  it("rejects path expansion, unknown commands, ambiguity and forbidden templates", () => {
    for (const changed of [
      { ...proposal, allowedRoots: ["../outside"] },
      { ...proposal, allowedRoots: ["other"] },
      { ...proposal, commandIds: ["invented"] },
      { ...proposal, ambiguities: ["Which behavior?"] },
    ]) {
      assert.throws(() => compileContract({ ticketId: "T-1", project, proposal: changed, baseCommit: "a".repeat(40) }), PolicyError);
    }
    const remote = structuredClone(project);
    remote.commands[0]!.args = ["push", "origin", "main"];
    remote.commands[0]!.executable = "git";
    assert.throws(() => compileContract({ ticketId: "T-1", project: remote, proposal, baseCommit: "a".repeat(40) }), /Forbidden/);
  });
  it("normalizes roots and matches only exact descendants", () => {
    assert.equal(normalizeRoot("./src/"), "src");
    assert.equal(isPathAllowed("src/feature/a.ts", ["src"]), true);
    assert.equal(isPathAllowed("src-other/a.ts", ["src"]), false);
    assert.throws(() => normalizeRoot("C:/outside"));
  });
});
