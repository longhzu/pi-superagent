import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { canonicalJson, type ProjectPolicy, type TaskProposal } from "@superagent/contracts";
import { DEFAULT_UPSTREAM_MODEL, assertContractUnchanged, compileContract, resolveUpstreamModel } from "./policy.js";

// These cases exist because a contract used to name one model while the broker sent another. On
// 2026-11-26 that divergence was found twice over: the S28/S29 harness could not record the model it
// actually ran, and the scheduler's own guard rejected any attempt to do so honestly.

function project(overrides: Partial<ProjectPolicy> = {}): ProjectPolicy {
  return {
    id: "model-project",
    name: "Model binding project",
    sourcePath: "/tmp/model-project",
    policyVersion: "m3-v1",
    allowedRoots: ["src"],
    commands: [],
    activeMinutes: 10,
    repairRounds: 1,
    tokenLimit: 200000,
    ...overrides,
  };
}

const proposal: TaskProposal = {
  goal: "Bind the model the run will actually use.",
  audience: "Operators",
  includedScope: ["src"],
  excludedScope: [],
  allowedRoots: ["src"],
  commandIds: [],
  acceptance: [{ id: "A1", text: "The contract names the executed model", required: true }],
  risks: [],
  ambiguities: [],
  steps: [],
};

const baseCommit = "b".repeat(40);

describe("contract model binding", () => {
  it("keeps the historical default byte-for-byte when a project names no model", () => {
    const contract = compileContract({ ticketId: "T-1", project: project(), proposal, baseCommit });
    assert.deepEqual(contract.model, { provider: "upstream", name: "deepseek-v4.1-flash" });
    assert.deepEqual(DEFAULT_UPSTREAM_MODEL, contract.model);
    assert.doesNotThrow(() => assertContractUnchanged(contract, project(), baseCommit));
  });

  it("records the project's model when one is configured", () => {
    const configured = project({ model: { provider: "upstream", name: "qwen3.8-flash" } });
    const contract = compileContract({ ticketId: "T-2", project: configured, proposal, baseCommit });
    assert.deepEqual(contract.model, { provider: "upstream", name: "qwen3.8-flash" });
    assert.doesNotThrow(() => assertContractUnchanged(contract, configured, baseCommit));
  });

  it("rejects a contract whose model differs from the project policy", () => {
    // This is the property that made the S28 run fail: the guard must not accept a contract that names a
    // model the policy would not produce.
    const bound = compileContract({
      ticketId: "T-3",
      project: project({ model: { provider: "upstream", name: "qwen3.8-flash" } }),
      proposal,
      baseCommit,
    });
    assert.throws(
      () => assertContractUnchanged(bound, project(), baseCommit),
      /TaskContract differs/,
    );
  });

  it("changes the contract hash when the bound model changes", () => {
    const first = compileContract({ ticketId: "T-4", project: project(), proposal, baseCommit });
    const second = compileContract({
      ticketId: "T-4",
      project: project({ model: { provider: "upstream", name: "other-model" } }),
      proposal,
      baseCommit,
    });
    assert.notEqual(canonicalJson(first), canonicalJson(second),
      "a different executed model must be a different contract, not the same approved bytes");
  });
});

describe("resolveUpstreamModel", () => {
  it("prefers the bound contract model over a deployment override", () => {
    assert.deepEqual(
      resolveUpstreamModel({ provider: "upstream", name: "bound-model" }, { PI_SUPERAGENT_MODEL: "override-model" }),
      { provider: "upstream", name: "bound-model" },
    );
  });

  it("falls back to the deployment override, then the default", () => {
    assert.deepEqual(resolveUpstreamModel(null, { PI_SUPERAGENT_MODEL: "override-model" }),
      { provider: "upstream", name: "override-model" });
    assert.deepEqual(resolveUpstreamModel(null, {}), DEFAULT_UPSTREAM_MODEL);
    assert.deepEqual(resolveUpstreamModel({ provider: "", name: "  " }, {}), DEFAULT_UPSTREAM_MODEL);
  });
});
