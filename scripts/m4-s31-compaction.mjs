#!/usr/bin/env node
// Gate S31: compaction keeps a recoverable cursor and accounts its cost against the real fence.
import path from "node:path";
import { importProduct, runM4Gate, printGate } from "./m4-gate-runner.mjs";
import { appendEvents, makeDirectory, runningTicket } from "./m4-gate-fixture.mjs";

const result = await runM4Gate("S31", async ({ check, summarize }) => {
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { StructuredMemoryPort } = await importProduct("apps/server/dist/memory/memory-service.js");

  const directory = makeDirectory("m4-s31-");
  const store = new Store(path.join(directory, "control.db"));
  try {
    const { ticketId } = runningTicket({ Store, contracts, store, projectId: "m4-s31" });
    const port = new StructuredMemoryPort(store);
    const baseline = store.listEvents(ticketId).length;
    appendEvents(store, ticketId, 6);
    const plan = port.compact({
      ticketId,
      summary: "Six worker steps completed; the export size question is still open.",
      inputTokens: 900,
      outputTokens: 120,
      model: "qwen3.8-flash",
    });
    const usageAfter = store.listUsage(ticketId);
    const charged = usageAfter.filter((record) => record.requestId === plan.compaction?.usageRequestId);

    check("the covered range is recorded", plan.compaction !== null && plan.compaction.throughSeq >= 6,
      `throughSeq ${plan.compaction?.throughSeq}`);
    check("the summary cost is charged once through the real fence",
      charged.length === 1 && charged[0].total === 1020 && charged[0].simulated === false,
      JSON.stringify(charged.map((record) => ({ total: record.total, simulated: record.simulated }))));
    check("the cursor advances to the first uncovered event",
      store.compactionCursor(ticketId) === plan.compaction?.nextCursor,
      `cursor ${store.compactionCursor(ticketId)} nextCursor ${plan.compaction?.nextCursor}`);

    // Recovery has to survive the process, not just the function call.
    store.close();
    const reopened = new Store(path.join(directory, "control.db"));
    try {
      const reopenedPort = new StructuredMemoryPort(reopened);
      const working = reopenedPort.workingMemory(ticketId);
      check("a reopened database resumes at the same cursor",
        reopened.compactionCursor(ticketId) === plan.compaction?.nextCursor && working.cursor === plan.compaction?.nextCursor,
        `reopened ${reopened.compactionCursor(ticketId)}`);
      check("the recovered summary stays usable and marked untrusted",
        working.summaryUsable === true && working.trust === "UNTRUSTED_CONTEXT"
        && working.compaction?.summary.startsWith("Six worker steps"),
        JSON.stringify({ usable: working.summaryUsable, trust: working.trust }));
      const after = reopened.listEvents(ticketId).filter((event) => event.seq >= working.cursor).map((event) => event.seq);
      check("no event between the runs is lost or double-covered",
        after.every((seq) => seq > plan.compaction?.throughSeq) && after.length === reopened.listEvents(ticketId).length - (plan.compaction?.throughSeq ?? 0),
        `visible ${JSON.stringify(after)} of ${reopened.listEvents(ticketId).length} events`);

      // Replaying the same compaction must not charge the budget a second time.
      const before = reopened.listUsage(ticketId).reduce((sum, record) => sum + record.total, 0);
      const replay = reopened.recordCompaction({
        ticketId,
        summary: "Six worker steps completed; the export size question is still open.",
        fromCursor: 0,
        throughSeq: plan.compaction.throughSeq,
        inputTokens: 900,
        outputTokens: 120,
        model: "qwen3.8-flash",
      });
      const afterTotal = reopened.listUsage(ticketId).reduce((sum, record) => sum + record.total, 0);
      check("replaying a compaction returns the same row and charges nothing more",
        replay.id === plan.compaction.id && afterTotal === before, `before ${before} after ${afterTotal}`);

      let refused = false;
      try {
        reopened.recordCompaction({
          ticketId, summary: "Different story for the same range", fromCursor: 0,
          throughSeq: plan.compaction.throughSeq, inputTokens: 10, outputTokens: 1, model: "qwen3.8-flash",
        });
      } catch (error) {
        refused = /COMPACTION_CONFLICT/.test(String(error?.message ?? error));
      }
      check("a different summary for the same range is refused", refused);

      summarize({
        baselineEvents: baseline,
        throughSeq: plan.compaction?.throughSeq,
        nextCursor: plan.compaction?.nextCursor,
        chargedTotal: charged[0]?.total ?? 0,
      });
    } finally {
      reopened.close();
    }
  } finally {
    try { store.close(); } catch { /* the reopened branch already closed it */ }
  }
});

console.log(printGate("S31", result));
process.exitCode = result.exitCode;
