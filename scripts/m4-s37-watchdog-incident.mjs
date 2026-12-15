#!/usr/bin/env node
// Gate S37: loops, drift, stalls and excessive waits must each yield an explainable incident.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { importProduct, runM4Gate, printGate } from "./m4-gate-runner.mjs";
import { appendEvents, makeDirectory, runningTicket } from "./m4-gate-fixture.mjs";

const result = await runM4Gate("S37", async ({ check, summarize }) => {
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { StructuredMemoryPort } = await importProduct("apps/server/dist/memory/memory-service.js");
  const { Watchdog } = await importProduct("apps/server/dist/watchdog/watchdog.js");

  const directory = makeDirectory("m4-s37-");
  const store = new Store(path.join(directory, "control.db"));
  try {
    const memory = new StructuredMemoryPort(store, [directory]);
    const watchdog = new Watchdog(store, memory, { staleMs: 10_000, excessiveWaitMs: 5_000, loopThreshold: 3 });
    // Two Tickets, because these are two different conditions: STALL needs an assignment that is still
    // RUNNING, while EXCESSIVE_WAIT needs one parked in WAITING_USER. Forcing them into one Ticket made
    // the second write overwrite the state the first signal measures.
    const stalled = runningTicket({ Store, contracts, store, projectId: "m4-s37", workerSlot: "worker-1" });
    const waiting = runningTicket({ Store, contracts, store, projectId: "m4-s37", workerSlot: "worker-2" });
    const { ticketId, mandate, assignment } = stalled;

    // Loop: three repairs with the same failure signature and the same progress digest. Recorded first
    // because writing a repair attempt refreshes the assignment timestamp, which is what the stall check
    // measures.
    for (let round = 0; round < 3; round += 1) {
      store.recordRepairAttempt({
        ticketId, assignmentId: assignment.id, finalHead: "b".repeat(40),
        failureSignature: "test suite fails on the same assertion", progressDigest: "no files changed",
        failureSummary: "Round produced no progress",
      });
    }
    appendEvents(store, ticketId, 1);
    // Stall last: creating a PendingAction touches the assignment row, so ageing it earlier would be
    // undone by the next write and the STALL signal would never fire.
    store.db.prepare("UPDATE assignments SET updated_at=? WHERE id=?")
      .run(new Date(Date.now() - 60_000).toISOString(), assignment.id);
    // Excessive wait on a separate Ticket: its assignment is parked in WAITING_USER by design.
    store.createPendingAction({
      id: randomUUID(), ticketId: waiting.ticketId, assignmentId: waiting.assignment.id,
      agentNodeId: null, workerSlot: null, leaseGeneration: waiting.assignment.leaseGeneration,
      approvalHash: waiting.mandate.approvalHash, inputDigest: "d".repeat(64),
      toolName: "edit", reason: "Needs approval to touch a file outside the first attempt",
      summary: "Edit src/report.ts", state: "PENDING", createdAt: new Date(Date.now() - 30_000).toISOString(),
    });

    const report = watchdog.observe();
    const kinds = report.signals.map((signal) => signal.kind);
    check("a stalled assignment raises STALL", kinds.includes("STALL"), kinds.join(","));
    check("repeated no-progress repairs raise LOOP", kinds.includes("LOOP"), kinds.join(","));
    check("an old pending approval raises EXCESSIVE_WAIT", kinds.includes("EXCESSIVE_WAIT"), kinds.join(","));
    check("every signal carries an evidence object a human can read",
      report.signals.every((signal) => signal.evidence && Object.keys(signal.evidence).length > 0
        && typeof signal.summary === "string" && signal.summary.length > 10));
    check("each incident is bound to a Ticket and a severity",
      report.incidents.length > 0 && report.incidents.every((incident) =>
        [ticketId, waiting.ticketId].includes(incident.ticketId)
        && ["low", "medium", "high"].includes(incident.severity)));
    check("an incident records how it was detected",
      report.incidents.every((incident) => /^[a-f0-9]{64}$/.test(incident.snapshotDigest)
        && typeof incident.summary === "string" && incident.summary.length > 10));
    // Only the first incident transitions the Ticket; later ones observe an already paused Ticket, which
    // is the correct behaviour and is asserted as such rather than smoothed over.
    check("the first incident pauses the Ticket safely and states an administrator is required",
      report.incidents[0]?.safePaused === true && store.getTask(ticketId).state === "PAUSED"
      && report.incidents.every((incident) => typeof incident.safePaused === "boolean"),
      JSON.stringify({ first: report.incidents[0]?.safePaused, state: store.getTask(ticketId).state }));
    check("a snapshot Chain-of-Recall is bound where available",
      report.incidents.every((incident) => typeof incident.evidenceRefId === "string" || incident.evidenceRefId === null),
      JSON.stringify(report.incidents.map((incident) => incident.evidenceRefId)));

    // Repeating the observation must not pile up duplicate incidents for the same snapshot.
    const before = store.listIncidents({ ticketId }).length;
    watchdog.observe();
    const after = store.listIncidents({ ticketId }).length;
    check("re-observing the same condition does not duplicate incidents", after === before, `before ${before} after ${after}`);
    check("the waiting Ticket is paused too", store.getTask(waiting.ticketId).state === "PAUSED");
    check("the report recommends an action a human takes, not one the Watchdog takes",
      report.recommendations.length > 0 && /administrator resumes or cancels/i.test(report.recommendations.join(" ")));
    summarize({ kinds, incidents: report.incidents.length, tickets: [ticketId, waiting.ticketId] });
  } finally {
    store.close();
  }
});

console.log(printGate("S37", result));
process.exitCode = result.exitCode;
