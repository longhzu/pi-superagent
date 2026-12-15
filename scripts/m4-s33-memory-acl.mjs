#!/usr/bin/env node
// Gate S33: recall must be filtered by project, actor, Ticket and data category.
import path from "node:path";
import { importProduct, runM4Gate, printGate } from "./m4-gate-runner.mjs";
import { appendEvents, attachEvidence, makeDirectory, runningTicket } from "./m4-gate-fixture.mjs";

const result = await runM4Gate("S33", async ({ check, summarize }) => {
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { StructuredMemoryPort } = await importProduct("apps/server/dist/memory/memory-service.js");

  const directory = makeDirectory("m4-s33-");
  const store = new Store(path.join(directory, "control.db"));
  try {
    const port = new StructuredMemoryPort(store, [directory]);
    const alpha = runningTicket({ Store, contracts, store, projectId: "m4-proj-alpha", workerSlot: "worker-1" });
    const beta = runningTicket({ Store, contracts, store, projectId: "m4-proj-beta", workerSlot: "worker-2" });
    appendEvents(store, alpha.ticketId, 2);
    appendEvents(store, beta.ticketId, 2);
    attachEvidence({ store, directory, ticketId: alpha.ticketId, assignmentId: alpha.assignment.id });
    const alphaRef = port.indexTicket(alpha.ticketId, "Alpha project private outcome");
    const betaRef = port.indexTicket(beta.ticketId, "Beta project private outcome");

    const alphaAsAdministrator = store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Administrator" });
    check("an administrator sees only their project",
      alphaAsAdministrator.length === 1 && alphaAsAdministrator[0]?.id === alphaRef?.id
      && !alphaAsAdministrator.some((ref) => ref.id === betaRef?.id),
      alphaAsAdministrator.map((ref) => ref.id).join(","));
    const crossProject = store.listMemoryRefs({ projectId: "m4-proj-beta", actor: "Worker", ticketId: alpha.ticketId });
    check("a Ticket cannot be recalled under another project, even by id",
      crossProject.length === 0, JSON.stringify(crossProject.map((ref) => ref.id)));

    // Non-administrator actors are ticket-scoped by design: they see nothing unless they name the Ticket
    // they are working on, and then only within their allowed categories. Asserting the loose form here
    // would have described a wider grant than the store actually gives.
    const reviewRef = store.createMemoryRef({
      projectId: "m4-proj-alpha", ticketId: alpha.ticketId, threadId: null, actor: "Administrator",
      dataCategory: "review", summary: "Reviewer note for alpha", chain: alphaRef.chain,
    });
    const routerScoped = store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Router", ticketId: alpha.ticketId });
    check("a Router scoped to its Ticket sees task memory but not review notes",
      routerScoped.some((ref) => ref.dataCategory === "task") && routerScoped.every((ref) => !["review", "incident"].includes(ref.dataCategory)),
      routerScoped.map((ref) => ref.dataCategory).join(","));
    const reviewerScoped = store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Reviewer", ticketId: alpha.ticketId });
    check("a Reviewer reaches the review category on the same Ticket",
      reviewerScoped.some((ref) => ref.id === reviewRef.id), reviewerScoped.map((ref) => ref.id).join(","));
    const workerScoped = store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Worker", ticketId: alpha.ticketId });
    check("a Worker cannot read review-category memory on the same Ticket",
      workerScoped.every((ref) => !["review", "incident"].includes(ref.dataCategory)),
      workerScoped.map((ref) => ref.dataCategory).join(","));
    const watchdogScoped = store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Watchdog", ticketId: alpha.ticketId });
    check("a Watchdog never reaches task-category memory",
      watchdogScoped.every((ref) => ["incident", "evidence", "review"].includes(ref.dataCategory)),
      watchdogScoped.map((ref) => ref.dataCategory).join(","));
    const otherTicket = store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Worker", ticketId: beta.ticketId });
    check("naming another Ticket inside the same project returns nothing", otherTicket.length === 0);

    // Unknown actors and unknown projects return nothing rather than everything.
    check("an unrecognised actor receives nothing",
      store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Stranger" }).length === 0);
    check("an unrecognised project receives nothing",
      store.listMemoryRefs({ projectId: "m4-proj-ghost", actor: "Administrator" }).length === 0);

    const scoped = store.listMemoryRefs({ projectId: "m4-proj-alpha", actor: "Administrator", ticketId: beta.ticketId });
    check("a cross-project Ticket id yields no rows in this project", scoped.length === 0, JSON.stringify(scoped.map((ref) => ref.id)));
    summarize({ alphaRef: alphaRef?.id, betaRef: betaRef?.id });
  } finally {
    store.close();
  }
});

console.log(printGate("S33", result));
process.exitCode = result.exitCode;
