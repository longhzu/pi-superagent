import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { OperationStore, workerRequestSchema } from "./protocol.js";

describe("worker operation durability", () => {
  it("replays acknowledged results without a second side effect", () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-ops-"));
    const operations = new OperationStore(home);
    const id = randomUUID();
    operations.begin(id);
    operations.complete(id, { acknowledged: true });
    const restored = new OperationStore(home);
    assert.deepEqual(restored.replay(id), { acknowledged: true });
  });
  it("denies replay of an interrupted pending operation", () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-ops-"));
    const operations = new OperationStore(home);
    const id = randomUUID();
    operations.begin(id);
    assert.throws(() => new OperationStore(home).replay(id), /replay denied/);
  });
  it("fails closed when operation history is corrupt", () => {
    const home = mkdtempSync(path.join(tmpdir(), "superagent-ops-"));
    new OperationStore(home);
    const file = path.join(home, "superagent-state", "operations.json");
    writeFileSync(file, "not-json", { encoding: "utf8" });
    assert.equal(readFileSync(file, "utf8"), "not-json");
    assert.throws(() => new OperationStore(home), /refusing to risk replay/);
  });
  it("accepts 0.2 input delivery and rejects a legacy 0.1 mutation", () => {
    const request = {
      schemaVersion: "0.2", type: "deliverInput", operationId: randomUUID(),
      ticketId: "T-1", assignmentId: randomUUID(), leaseGeneration: 1,
      inputId: "IN-1", body: "Apply the new constraint", approvalHash: "a".repeat(64),
    };
    assert.equal(workerRequestSchema.parse(request).type, "deliverInput");
    assert.throws(() => workerRequestSchema.parse({ ...request, schemaVersion: "0.1" }));
  });
  it("accepts a lease-bound Agent wake request", () => {
    const request = {
      schemaVersion: "0.2", type: "wakeAgent", operationId: randomUUID(),
      ticketId: "T-1", assignmentId: randomUUID(), leaseGeneration: 1, workerSlot: "worker-1",
      approvalHash: "a".repeat(64), reason: "All child work settled.",
    };
    assert.equal(workerRequestSchema.parse(request).type, "wakeAgent");
    assert.throws(() => workerRequestSchema.parse({ ...request, reason: "" }));
  });
  it("accepts a bound Codex profile and rejects unknown executors", () => {
    const request = {
      schemaVersion: "0.2", type: "prepare", operationId: randomUUID(),
      ticketId: "T-1", assignmentId: randomUUID(), leaseGeneration: 1, workerSlot: "worker-1",
      agentNodeId: randomUUID(), agentMode: "worker", allowedRoots: ["src"],
      executor: "codex", profileId: "codex-test",
      profile: {
        profileId: "codex-test", executorKind: "codex", purpose: "worker", riskTier: "standard",
        requestedModelAlias: "gpt-6-astra", resolvedProvider: "custom", resolvedModelId: "gpt-6-astra",
        requestedReasoning: "xhigh", effectiveReasoning: "xhigh", metered: false,
        status: "UNVERIFIED", adapterVersion: "codex-exec-1", capabilityHash: "a".repeat(64),
      },
      workspacePath: "C:\\work", workspaceDigest: "b".repeat(64),
      mandatePath: "C:\\control\\mandate.json", commandRuntimePath: "C:\\control\\commands.json",
    };
    assert.equal(workerRequestSchema.parse(request).type, "prepare");
    assert.throws(() => workerRequestSchema.parse({ ...request, executor: "unknown" }));
  });
  it("binds a coordinator role separately from the read-only tool mode", () => {
    const request = {
      schemaVersion: "0.2", type: "prepare", operationId: randomUUID(),
      ticketId: "T-1", assignmentId: randomUUID(), leaseGeneration: 1, workerSlot: "worker-1",
      agentNodeId: randomUUID(), agentMode: "read_only", agentRole: "coordinator", allowedRoots: ["src"],
      executor: "pi", profileId: "pi-legacy-worker",
      workspacePath: "C:\\work", workspaceDigest: "b".repeat(64),
      mandatePath: "C:\\control\\mandate.json", commandRuntimePath: "C:\\control\\commands.json",
    };
    assert.equal(workerRequestSchema.parse(request).agentRole, "coordinator");
    assert.throws(() => workerRequestSchema.parse({ ...request, agentRole: "owner" }));
  });
});
