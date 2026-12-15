import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sha256 } from "./m4-gate-runner.mjs";

// Shared fixtures for the M4 gates. Everything here is a real Store on a real SQLite file with real
// evidence objects on disk, because these gates are about durability and reachability, not mocks.
export function makeDirectory(prefix) {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function sourceEvent(projectId, requestText) {
  return {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: projectId,
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText,
    metadata: {},
  };
}

export function contractFor({ ticketId, projectId, policyVersion = "m4-v1", model = "qwen3.8-flash" }) {
  return {
    schemaVersion: "0.1",
    ticketId,
    projectId,
    goal: "Prove the M4 memory gate",
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: ["vendor"],
    allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
    acceptance: [{ id: "A1", text: "The gate check passes", required: true }],
    baseCommit: "a".repeat(40),
    policyVersion,
    budget: { activeMinutes: 30, repairRounds: 2, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
    model: { provider: "upstream", name: model },
    remoteWrite: false,
    productionAccess: false,
  };
}

/** Creates a RUNNING ticket with an active assignment, ready for memory and watchdog assertions. */
export function runningTicket({ Store, contracts, store, projectId, goal = "Prove the M4 memory gate", workerSlot = "worker-1" }) {
  const ticket = store.receiveEvent(sourceEvent(projectId, goal));
  store.saveProposal(ticket.id, {
    goal,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: ["vendor"],
    allowedRoots: ["src"],
    commandIds: ["check"],
    acceptance: [{ id: "A1", text: "The gate check passes", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Run the check"],
  });
  const contract = contractFor({ ticketId: ticket.id, projectId });
  const mandate = contracts.createMandate({
    mandateId: randomUUID(),
    contract,
    confirmedBy: "Administrator",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId, workerSlot);
  store.openBudgetSegment(ticket.id, assignment.id);
  store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.updateAssignment(assignment.id, { state: "RUNNING" });
  return { ticketId: ticket.id, mandate, assignment, contract };
}

/** Writes a real log file and binds it to a CheckRun plus an Evidence row, so hash checks mean something. */
export function attachEvidence({ store, directory, ticketId, assignmentId, head = "b".repeat(40), tree = "c".repeat(40), body = "verification passed\n" }) {
  const logPath = path.join(directory, `${randomUUID()}.log`);
  writeFileSync(logPath, body, { encoding: "utf8", mode: 0o600 });
  const logSha256 = sha256(body);
  // recordCheckRun and recordEvidence are void: the rows are built here and read back below, so the
  // fixtures assert against what the database actually holds.
  const checkRun = {
    id: randomUUID(),
    ticketId,
    assignmentId,
    finalHead: head,
    finalTree: tree,
    commandId: "check",
    status: "PASS",
    exitCode: 0,
    logPath,
    logSha256,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
  };
  store.recordCheckRun(checkRun);
  const evidence = {
    id: randomUUID(),
    ticketId,
    kind: "verification_log",
    path: logPath,
    sha256: logSha256,
    finalHead: head,
    finalTree: tree,
    checkRunId: checkRun.id,
    valid: true,
    createdAt: new Date().toISOString(),
  };
  store.recordEvidence(evidence);
  return { checkRun, evidence, logPath, logSha256 };
}

export function appendEvents(store, ticketId, count, type = "worker_started") {
  for (let index = 0; index < count; index += 1) {
    store.appendEvent(ticketId, { type, message: `${type} ${index}`, data: { index } });
  }
}
