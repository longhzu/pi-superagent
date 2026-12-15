#!/usr/bin/env node
// Gate S32: a MemoryRef must trace hop by hop to Event, Evidence and the raw object, verifying hashes.
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { importProduct, runM4Gate, printGate } from "./m4-gate-runner.mjs";
import { appendEvents, attachEvidence, makeDirectory, runningTicket } from "./m4-gate-fixture.mjs";

const result = await runM4Gate("S32", async ({ check, summarize }) => {
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { StructuredMemoryPort } = await importProduct("apps/server/dist/memory/memory-service.js");

  const directory = makeDirectory("m4-s32-");
  const store = new Store(path.join(directory, "control.db"));
  try {
    const port = new StructuredMemoryPort(store, [directory]);
    const { ticketId, assignment } = runningTicket({ Store, contracts, store, projectId: "m4-s32" });
    appendEvents(store, ticketId, 3);
    const { checkRun, evidence, logPath } = attachEvidence({
      store, directory, ticketId, assignmentId: assignment.id,
    });
    const ref = port.indexTicket(ticketId, "S32 chain over event, check run and evidence");
    const chainTypes = (ref?.chain ?? []).map((step) => step.type);

    check("the ref chains ticket, events, check run and evidence",
      chainTypes.includes("ticket") && chainTypes.includes("event") && chainTypes.includes("check_run") && chainTypes.includes("evidence"),
      chainTypes.join(","));
    const verified = port.validateChain(ref);
    check("an intact chain validates against the live database and the raw log",
      verified.valid === true && verified.brokenAtSequence === null, JSON.stringify(verified));

    // Break the raw object: the hash must catch it at the evidence hop, not report a valid memory.
    const original = readFileSync(logPath, "utf8");
    writeFileSync(logPath, `${original}tampered\n`, { encoding: "utf8", mode: 0o600 });
    const tampered = port.validateChain(ref);
    check("a modified raw log is detected at its own hop",
      tampered.valid === false && /RAW_OBJECT_HASH_MISMATCH/.test(tampered.reason ?? "")
      && tampered.brokenAtSequence !== null, JSON.stringify(tampered));
    writeFileSync(logPath, original, { encoding: "utf8", mode: 0o600 });
    check("restoring the bytes makes the chain verify again", port.validateChain(ref).valid === true);

    // Break the ordering: a chain must be contiguous, and a reordered step must not validate.
    const reordered = { ...ref, chain: [ref.chain[1], ref.chain[0], ...ref.chain.slice(2)].map((step, index) => ({ ...step, sequence: index + 1 })) };
    const reorderedResult = port.validateChain(reordered);
    check("a reordered chain is rejected rather than accepted on digest match alone",
      reorderedResult.valid === false, JSON.stringify(reorderedResult));

    // Invalidate the evidence row itself.
    store.db.prepare("UPDATE evidence SET valid=0 WHERE id=?").run(evidence.id);
    const invalidated = port.validateChain(ref);
    check("an invalidated evidence row breaks the chain",
      invalidated.valid === false && /EVIDENCE_MISSING_OR_INVALID/.test(invalidated.reason ?? ""), JSON.stringify(invalidated));
    store.db.prepare("UPDATE evidence SET valid=1 WHERE id=?").run(evidence.id);

    // A check run log that is gone must be reported as missing, never as verified.
    const otherDirectory = makeDirectory("m4-s32-b-");
    const otherStore = new Store(path.join(otherDirectory, "control.db"));
    try {
      const otherTicket = runningTicket({ Store, contracts, store: otherStore, projectId: "m4-s32b" });
      const other = attachEvidence({ store: otherStore, directory: otherDirectory, ticketId: otherTicket.ticketId, assignmentId: otherTicket.assignment.id });
      const otherRef = new StructuredMemoryPort(otherStore, [otherDirectory]).indexTicket(otherTicket.ticketId, "missing raw object");
      writeFileSync(other.logPath, "replaced after indexing", { encoding: "utf8" });
      const missing = new StructuredMemoryPort(otherStore, [otherDirectory]).validateChain(otherRef);
      check("a replaced raw log is caught by digest, not by path existence",
        missing.valid === false, JSON.stringify(missing));
    } finally {
      otherStore.close();
    }

    check("the CheckRun and Evidence rows agree with the chain",
      store.getCheckRunById(checkRun.id)?.logSha256 === evidence.sha256);
    summarize({ chainLength: ref?.chain.length ?? 0, hops: chainTypes });
  } finally {
    store.close();
  }
});

console.log(printGate("S32", result));
process.exitCode = result.exitCode;
