import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, contractHash, createMandate, verifyMandate } from "../src/canonical.ts";
import type { TaskContract } from "../src/index.ts";

const contract: TaskContract = {
  schemaVersion: "0.1", ticketId: "T-1", projectId: "demo", goal: "Implement a safe small change",
  audience: "operators", includedScope: ["src"], excludedScope: ["deploy"], allowedRoots: ["src"],
  commands: [], acceptance: [{ id: "A1", text: "test passes", required: true }],
  baseCommit: "a".repeat(40), policyVersion: "p1",
  budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
  model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
};

test("canonical JSON sorts recursively and rejects invalid values", () => {
  assert.equal(canonicalJson({ z: 1, a: { y: 2, x: 1 } }), '{"a":{"x":1,"y":2},"z":1}');
  assert.throws(() => canonicalJson({ bad: Number.NaN }));
  assert.throws(() => canonicalJson({ bad: undefined }));
});

test("mandate binds contract, approver, time, policy and base", () => {
  const mandate = createMandate({ mandateId: "M-1", contract, confirmedBy: "Administrator", confirmedAt: "2026-11-17T00:00:00Z" });
  assert.equal(contractHash(contract), mandate.contractHash);
  assert.equal(verifyMandate(mandate), true);
  const changed = structuredClone(mandate);
  changed.contract.allowedRoots.push("other");
  assert.equal(verifyMandate(changed), false);
  const later = createMandate({ mandateId: "M-1", contract, confirmedBy: "Administrator", confirmedAt: "2026-11-17T00:01:00Z" });
  assert.notEqual(later.approvalHash, mandate.approvalHash);
});
