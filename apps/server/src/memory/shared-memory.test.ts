import assert from "node:assert/strict";
import type { SemanticMemoryHealth, SemanticMemoryRecord, SemanticMemoryRetainInput } from "@superagent/contracts";
import { describe, it } from "vitest";
import {
  SharedMemory, type SharedMemoryBackend, type SharedMemoryRetainInput,
} from "./shared-memory.js";

const healthy: SemanticMemoryHealth = { provider: "hindsight", available: true, reason: null, observedAt: "2026-12-14T00:00:00.000Z" };

function recordFor(input: SemanticMemoryRetainInput): SemanticMemoryRecord {
  return {
    externalId: `pi-superagent-${input.projectId}-${input.sourceRefId}`,
    projectId: input.projectId,
    summary: input.summary,
    sourceRefId: input.sourceRefId,
    score: null,
  };
}

function backend(options: { available?: boolean; fail?: boolean; confirmWrite?: boolean } = {}) {
  const retained: SemanticMemoryRetainInput[] = [];
  const recalls: Array<{ projectId: string; query: string; limit?: number }> = [];
  let ensured = 0;
  const impl: SharedMemoryBackend = {
    async health() { return { ...healthy, available: options.available ?? true }; },
    async ensureBank() { ensured += 1; return { created: ensured === 1 }; },
    async retain(input) {
      if (options.fail) throw new Error("provider down");
      retained.push(input);
      return options.confirmWrite === false ? null : recordFor(input);
    },
    async recall(scope) {
      if (options.fail) throw new Error("provider down");
      recalls.push(scope);
      return [recordFor({ projectId: scope.projectId, ticketId: null, dataCategory: "task", summary: "kept", sourceRefId: "executor-x" })];
    },
  };
  return { impl, retained, recalls, ensured: () => ensured };
}

const retainInput: SharedMemoryRetainInput = {
  projectId: "alpha", role: "assistant", dataCategory: "task",
  summary: "Assistant plan summary", sourceRefId: "plan-1",
};

describe("shared Hindsight bank", () => {
  it("prefixes the source reference with the role and passes role, project and category through", async () => {
    const b = backend();
    const memory = new SharedMemory(b.impl, "pi-superagent-shared");
    const assistant = await memory.retain(retainInput);
    const executor = await memory.retain({ ...retainInput, role: "executor", sourceRefId: "ticket-1" });
    assert.equal(assistant.available, true);
    assert.equal(assistant.reason, null);
    assert.equal(executor.available, true);
    assert.equal(b.retained[0]!.sourceRefId, "assistant-plan-1");
    assert.equal(b.retained[0]!.role, "assistant");
    assert.equal(b.retained[1]!.sourceRefId, "executor-ticket-1");
    assert.equal(b.retained[1]!.role, "executor");
    assert.equal(b.retained[1]!.projectId, "alpha");
    assert.equal(b.retained[1]!.dataCategory, "task");
    assert.equal(assistant.record?.externalId, "pi-superagent-alpha-assistant-plan-1");
  });

  it("ensures the bank lazily once before the first write", async () => {
    const b = backend();
    const memory = new SharedMemory(b.impl, "pi-superagent-shared");
    assert.equal(b.ensured(), 0);
    await memory.retain(retainInput);
    await memory.retain({ ...retainInput, sourceRefId: "plan-2" });
    await memory.recall({ projectId: "alpha", query: "plan", limit: 3 });
    assert.equal(b.ensured(), 1, "the bank is ensured before the first write, never on every call");
  });

  it("fails closed when the hindsight flag is off or the input is empty", async () => {
    const b = backend();
    const memory = new SharedMemory(b.impl, "pi-superagent-shared", () => false);
    const retained = await memory.retain(retainInput);
    const recalled = await memory.recall({ projectId: "alpha", query: "plan" });
    assert.deepEqual({ available: retained.available, record: retained.record }, { available: false, record: null });
    assert.deepEqual({ available: recalled.available, records: recalled.records }, { available: false, records: [] });
    assert.equal(b.retained.length, 0);
    assert.equal(b.recalls.length, 0);
    assert.equal(b.ensured(), 0);
    const enabled = new SharedMemory(b.impl, "pi-superagent-shared");
    assert.equal((await enabled.retain({ ...retainInput, summary: "   " })).available, false);
    assert.equal((await enabled.recall({ projectId: " ", query: "plan" })).available, false);
    assert.equal(b.retained.length, 0);
  });

  it("isolates recall by project and refuses to call a down provider", async () => {
    const b = backend();
    const memory = new SharedMemory(b.impl, "pi-superagent-shared");
    const recalled = await memory.recall({ projectId: "alpha", query: "plan", limit: 2 });
    assert.equal(recalled.available, true);
    assert.deepEqual(b.recalls, [{ projectId: "alpha", query: "plan", limit: 2 }]);
    assert.equal(recalled.records[0]!.projectId, "alpha");

    const down = backend({ available: false });
    const unhealthy = await new SharedMemory(down.impl, "pi-superagent-shared").recall({ projectId: "alpha", query: "plan" });
    assert.equal(unhealthy.available, false);
    assert.equal(down.recalls.length, 0, "a down provider is reported, not queried");
  });

  it("degrades without throwing and reports an unconfirmed write", async () => {
    const failing = backend({ fail: true });
    const memory = new SharedMemory(failing.impl, "pi-superagent-shared");
    const retained = await memory.retain(retainInput);
    assert.equal(retained.available, false);
    assert.equal(retained.record, null);
    assert.match(retained.reason ?? "", /provider down/);
    const recalled = await memory.recall({ projectId: "alpha", query: "plan" });
    assert.equal(recalled.available, false);
    assert.deepEqual(recalled.records, []);

    const unconfirmed = backend({ confirmWrite: false });
    const outcome = await new SharedMemory(unconfirmed.impl, "pi-superagent-shared").retain(retainInput);
    assert.equal(outcome.available, true);
    assert.equal(outcome.record, null);
    assert.match(outcome.reason ?? "", /did not confirm/);
  });

  it("reports health under the shared provider name", async () => {
    const b = backend();
    const health = await new SharedMemory(b.impl, "pi-superagent-shared").health();
    assert.equal(health.provider, "hindsight-shared");
    assert.equal(health.available, true);
  });
});
