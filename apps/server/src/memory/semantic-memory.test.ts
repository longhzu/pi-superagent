import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { SemanticMemoryRecord } from "@superagent/contracts";
import { MemoryFacade, UnavailableSemanticMemoryPort, type SemanticMemoryPort } from "./semantic-memory.js";

// Gate S35 is about honest degradation: an absent provider must never be reported as an empty memory,
// approved work must continue, and a task that genuinely needs semantic memory must stop rather than
// run on invented context.
class StubPort implements SemanticMemoryPort {
  constructor(
    readonly provider: string,
    private readonly available: boolean,
    private readonly records: SemanticMemoryRecord[] = [],
    private readonly failure: Error | null = null,
  ) {}

  async health() {
    return {
      provider: this.provider,
      available: this.available,
      reason: this.available ? null : "stub provider is down",
      observedAt: new Date().toISOString(),
    };
  }

  async retain() { return this.available ? this.records[0] ?? null : null; }
  async recall() {
    if (this.failure) throw this.failure;
    return this.available ? this.records : [];
  }

  async remove(requestedId: string) {
    return { requestedId, verified: this.available, evidence: {}, requestedAt: new Date().toISOString() };
  }
}

describe("UnavailableSemanticMemoryPort", () => {
  it("refuses to fabricate: retain yields nothing, recall is empty, delete is unverified", async () => {
    const port = new UnavailableSemanticMemoryPort();
    const health = await port.health();
    assert.equal(health.available, false);
    assert.equal(await port.retain({ projectId: "p", ticketId: null, dataCategory: "task", summary: "x", sourceRefId: "r" }), null);
    assert.deepEqual(await port.recall({ projectId: "p", query: "anything" }), []);
    const removal = await port.remove("ext-1");
    assert.equal(removal.verified, false, "an accepted-but-unconfirmable deletion is never proof");
  });
});

describe("MemoryFacade degradation", () => {
  it("lets approved work continue on structured memory when the provider is down", async () => {
    const facade = new MemoryFacade(new StubPort("stub", false));
    const decision = await facade.admit({ requiresSemanticMemory: false, hasApprovedWork: true });
    assert.equal(decision.proceed, true);
    assert.match(decision.reason, /Structured Chain-of-Recall continues approved work/);
  });

  it("pauses a new autonomous task that needs semantic memory", async () => {
    const facade = new MemoryFacade(new StubPort("stub", false));
    const decision = await facade.admit({ requiresSemanticMemory: true, hasApprovedWork: false });
    assert.equal(decision.proceed, false);
    assert.equal(decision.pause, true);
    assert.match(decision.reason, /paused rather than run without it/);
  });

  it("proceeds when the provider is actually available", async () => {
    const facade = new MemoryFacade(new StubPort("stub", true));
    const decision = await facade.admit({ requiresSemanticMemory: true, hasApprovedWork: false });
    assert.equal(decision.proceed, true);
  });

  it("distinguishes an empty answer from an unavailable provider", async () => {
    const down = new MemoryFacade(new StubPort("stub", false));
    const empty = new MemoryFacade(new StubPort("stub", true, []));
    const downResult = await down.recallSemantic({ projectId: "p", query: "q" });
    const emptyResult = await empty.recallSemantic({ projectId: "p", query: "q" });
    assert.equal(downResult.available, false);
    assert.equal(emptyResult.available, true);
    assert.deepEqual(emptyResult.records, []);
    assert.notEqual(downResult.reason, emptyResult.reason);
  });

  it("treats a throwing provider as unavailable instead of inventing records", async () => {
    const facade = new MemoryFacade(new StubPort("stub", true, [], new Error("connection reset")));
    const result = await facade.recallSemantic({ projectId: "p", query: "q" });
    assert.equal(result.available, false);
    assert.equal(result.records.length, 0);
    assert.match(result.reason ?? "", /connection reset/);
  });

  it("reports a retain only with the record the provider read back, and never fails silently as stored", async () => {
    const record: SemanticMemoryRecord = { externalId: "doc-1", projectId: "p", summary: "s", sourceRefId: "r", score: null };
    const input = { projectId: "p", ticketId: null, dataCategory: "task" as const, summary: "s", sourceRefId: "r" };
    const stored = await new MemoryFacade(new StubPort("stub", true, [record])).retain(input);
    assert.equal(stored.record?.externalId, "doc-1");
    assert.equal(stored.available, true);
    assert.equal(stored.reason, null);

    const down = await new MemoryFacade(new StubPort("stub", false)).retain(input);
    assert.equal(down.record, null);
    assert.equal(down.available, false);

    // A provider that answers but cannot point at the written unit is not a successful store.
    const unconfirmed = await new MemoryFacade(new StubPort("stub", true, [])).retain(input);
    assert.equal(unconfirmed.record, null);
    assert.equal(unconfirmed.available, true);
    assert.match(unconfirmed.reason ?? "", /did not confirm/);
  });
});
