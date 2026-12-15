#!/usr/bin/env node
// Gate S35: with the semantic provider unavailable, structured recall and approved work continue and no
// memory is fabricated. Everything this gate claims is decidable on this machine, because the claim is
// precisely about the absence of the external service.
import path from "node:path";
import { importProduct, runM4Gate, printGate } from "./m4-gate-runner.mjs";
import { appendEvents, attachEvidence, makeDirectory, runningTicket } from "./m4-gate-fixture.mjs";

const result = await runM4Gate("S35", async ({ check, summarize }) => {
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { StructuredMemoryPort } = await importProduct("apps/server/dist/memory/memory-service.js");
  const { MemoryFacade, UnavailableSemanticMemoryPort } = await importProduct("apps/server/dist/memory/semantic-memory.js");

  const directory = makeDirectory("m4-s35-");
  const store = new Store(path.join(directory, "control.db"));
  try {
    const port = new StructuredMemoryPort(store, [directory]);
    const { ticketId, assignment } = runningTicket({ Store, contracts, store, projectId: "m4-s35" });
    appendEvents(store, ticketId, 3);
    attachEvidence({ store, directory, ticketId, assignmentId: assignment.id });
    const ref = port.indexTicket(ticketId, "S35 structured memory survives an absent provider");
    const facade = new MemoryFacade(new UnavailableSemanticMemoryPort());

    const health = await facade.health();
    check("the provider is reported unavailable rather than silently empty",
      health.available === false && typeof health.reason === "string" && health.reason !== "", JSON.stringify(health));

    const structured = port.recall({ projectId: "m4-s35", actor: "Administrator" });
    check("structured recall still returns the indexed memory with a valid chain",
      structured.some((item) => item.ref.id === ref?.id && item.validation.valid === true),
      JSON.stringify(structured.map((item) => ({ id: item.ref.id, valid: item.validation.valid }))));
    check("structured results stay marked untrusted even when the provider is down",
      structured.every((item) => item.trust === "UNTRUSTED_CONTEXT"));

    const semantic = await facade.recallSemantic({ projectId: "m4-s35", query: "prior decisions" });
    check("no semantic records are invented in the provider's absence",
      semantic.available === false && semantic.records.length === 0, JSON.stringify(semantic));

    const continuation = await facade.admit({ requiresSemanticMemory: false, hasApprovedWork: true });
    check("an approved task continues on structured memory",
      continuation.proceed === true && /Structured Chain-of-Recall continues approved work/.test(continuation.reason),
      continuation.reason);
    const blocked = await facade.admit({ requiresSemanticMemory: true, hasApprovedWork: false });
    check("a new task that needs semantic memory is paused, not run on substitutes",
      blocked.proceed === false && blocked.pause === true, JSON.stringify(blocked));

    const removal = await facade.recallSemantic({ projectId: "m4-s35", query: "x" });
    check("deletion through an absent provider cannot be claimed as verified",
      (await new UnavailableSemanticMemoryPort().remove("ext-1")).verified === false && removal.records.length === 0);

    // A throwing provider degrades the same way, without surfacing a partial truth as a complete answer.
    const failing = new MemoryFacade({
      provider: "flaky",
      async health() { return { provider: "flaky", available: true, reason: null, observedAt: new Date().toISOString() }; },
      async retain() { return null; },
      async recall() { throw new Error("connection reset by peer"); },
      async remove(externalId) { return { requestedId: externalId, verified: false, evidence: {}, requestedAt: new Date().toISOString() }; },
    });
    const degraded = await failing.recallSemantic({ projectId: "m4-s35", query: "x" });
    check("a provider that throws is treated as unavailable, never as an empty memory",
      degraded.available === false && /connection reset/.test(degraded.reason ?? ""), JSON.stringify(degraded));
    summarize({ structuredHits: structured.length, refId: ref?.id });
  } finally {
    store.close();
  }
});

console.log(printGate("S35", result));
process.exitCode = result.exitCode;
