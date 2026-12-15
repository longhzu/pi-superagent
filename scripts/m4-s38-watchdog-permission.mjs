#!/usr/bin/env node
// Gate S38: the Watchdog may pause safely and nothing else. It must hold no resume, approve, extend,
// deliver or external-write capability, and the deterministic guards must not depend on it.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { importProduct, runM4Gate, printGate } from "./m4-gate-runner.mjs";
import { makeDirectory, runningTicket } from "./m4-gate-fixture.mjs";

const result = await runM4Gate("S38", async ({ check, summarize }) => {
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { StructuredMemoryPort } = await importProduct("apps/server/dist/memory/memory-service.js");
  const { Watchdog } = await importProduct("apps/server/dist/watchdog/watchdog.js");

  const directory = makeDirectory("m4-s38-");
  const store = new Store(path.join(directory, "control.db"));
  try {
    const memory = new StructuredMemoryPort(store, [directory]);
    const watchdog = new Watchdog(store, memory, { staleMs: 5_000, excessiveWaitMs: 5_000, loopThreshold: 3 });
    const { ticketId, mandate, assignment } = runningTicket({ Store, contracts, store, projectId: "m4-s38" });
    store.db.prepare("UPDATE assignments SET updated_at=? WHERE id=?")
      .run(new Date(Date.now() - 60_000).toISOString(), assignment.id);

    const contractBefore = JSON.stringify(store.getTask(ticketId).contract);
    const approvalBefore = store.getTask(ticketId).approvalHash;
    const budgetBefore = JSON.stringify(store.getTask(ticketId).usage);

    // Capability surface: nothing on the object or its prototype may name a mutating authority.
    const names = [
      ...Object.getOwnPropertyNames(Watchdog.prototype),
      ...Object.getOwnPropertyNames(watchdog),
      ...Object.getOwnPropertyNames(Object.getPrototypeOf(watchdog)),
    ];
    check("the Watchdog exposes no approve, resume, cancel, deliver, dispatch, send or credential method",
      names.every((name) => !/approve|resume|cancel|deliver|dispatch|push|outbox|send|credential|merge|deploy/i.test(name)),
      names.join(","));
    check("the Watchdog holds no external action handle beyond its injected read paths",
      typeof watchdog.observe === "function"
      && Object.getOwnPropertyNames(watchdog).sort().join(",") === "memoryPort,options,store",
      Object.getOwnPropertyNames(watchdog).sort().join(","));
    check("no broker, worker client, outbox dispatcher or HTTP handle is reachable from the object",
      !names.some((name) => /broker|dispatcher|httpClient|fetch|scheduler|delivery/i.test(name)),
      names.join(","));

    const report = watchdog.observe();
    check("observing pauses the Ticket safely", report.incidents.length > 0
      && store.getTask(ticketId).state === "PAUSED" && report.incidents[0].safePaused === true);
    check("a paused Ticket keeps its contract bytes", JSON.stringify(store.getTask(ticketId).contract) === contractBefore);
    check("a paused Ticket keeps its approval hash", store.getTask(ticketId).approvalHash === approvalBefore);
    check("observing did not move budget accounting", JSON.stringify(store.getTask(ticketId).usage) === budgetBefore);

    // Resume is an administrator action, not something the Watchdog can do or the pause implies.
    let resumeByWatchdog = false;
    try {
      // The Worker path cannot continue work on a PAUSED Ticket: the lease assertion refuses it.
      store.assertBudgetFence(ticketId, "Worker", mandate.mandateId, assignment.id, assignment.leaseGeneration);
      resumeByWatchdog = true;
    } catch { /* refused, which is the required behaviour */ }
    check("the paused Ticket refuses Worker lease use", resumeByWatchdog === false);

    // Outbox dispatch is refused while the Watchdog pause stands, so a pause cannot be used to write out.
    const message = store.createOutboxMessage({
      ticketId, actionKind: "comment", payload: { body: "post-pause note" }, idempotencyKey: `wd-${randomUUID()}`,
    });
    let approved = false;
    try {
      store.approveOutboxMessage({
        id: message.id, payloadDigest: message.payloadDigest, approvalHash: mandate.approvalHash,
        approvedBy: "Watchdog", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      approved = true;
    } catch { /* refused */ }
    check("an approval attributed to the Watchdog is refused or carries no authority",
      approved === false || store.getOutboxMessage(message.id).state === "PENDING",
      `state ${store.getOutboxMessage(message.id).state}`);

    // Deterministic guards stand on their own with no Watchdog in the process.
    const second = runningTicket({ Store, contracts, store, projectId: "m4-s38", workerSlot: "worker-2" });
    store.reserveUsage({ ticketId: second.ticketId, mandateId: second.mandate.mandateId, role: "Worker", amount: 149_900 });
    let fenced = false;
    try {
      store.reserveUsage({ ticketId: second.ticketId, mandateId: second.mandate.mandateId, role: "Worker", amount: 5_000 });
    } catch (error) {
      fenced = /TOKEN_BUDGET_EXHAUSTED/.test(String(error?.message ?? error));
    }
    check("the token fence closes without any Watchdog involvement", fenced);

    // Watchdog memory access is limited to incident, evidence and review categories.
    const watchdogRefs = store.listMemoryRefs({ projectId: "m4-s38", actor: "Watchdog", ticketId });
    check("the Watchdog actor cannot read task-category memory",
      watchdogRefs.every((ref) => ["incident", "evidence", "review"].includes(ref.dataCategory)),
      watchdogRefs.map((ref) => ref.dataCategory).join(","));
    summarize({ surface: names.length, incidents: report.incidents.length });
  } finally {
    store.close();
  }
});

console.log(printGate("S38", result));
process.exitCode = result.exitCode;
