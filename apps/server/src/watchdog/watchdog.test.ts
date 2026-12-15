import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, it } from "vitest";
import type { SourceEvent, TaskContract } from "@superagent/contracts";
import { createMandate } from "@superagent/contracts";
import { Store } from "../store/store.js";
import { StructuredMemoryPort } from "../memory/memory-service.js";
import { Watchdog } from "./watchdog.js";

const cleanups: Array<() => void> = [];
afterAll(() => { for (const fn of cleanups.reverse()) fn(); });

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-watchdog-"));
  const store = new Store(path.join(root, "control.db"));
  const memory = new StructuredMemoryPort(store, [root]);
  const watchdog = new Watchdog(store, memory, { staleMs: 10_000, excessiveWaitMs: 5_000, loopThreshold: 3 });
  cleanups.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Watchdog fixture", metadata: {},
  };
  const ticket = store.receiveEvent(event);
  return { root, store, memory, watchdog, ticket };
}

function activate(store: Store, ticketId: string, ageAssignment = 0) {
  store.saveProposal(ticketId, {
    goal: "Watchdog fixture", audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Check"],
  });
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId, projectId: "demo", goal: "Watchdog fixture", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
    acceptance: [{ id: "A1", text: "Check passes", required: true }], baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticketId, mandate.mandateId);
  store.openBudgetSegment(ticketId, assignment.id);
  store.updateTask(ticketId, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.updateAssignment(assignment.id, { state: "RUNNING" });
  if (ageAssignment > 0) store.db.prepare("UPDATE assignments SET updated_at=? WHERE id=?").run(new Date(Date.now() - ageAssignment).toISOString(), assignment.id);
  return { mandate, assignment };
}

describe("read-only Watchdog", () => {
  it("detects an excessive human wait and safely pauses the Ticket", () => {
    const x = fixture();
    const { mandate, assignment } = activate(x.store, x.ticket.id);
    x.store.createPendingAction({
      id: randomUUID(), ticketId: x.ticket.id, assignmentId: assignment.id, agentNodeId: null, workerSlot: null,
      leaseGeneration: assignment.leaseGeneration, approvalHash: mandate.approvalHash, inputDigest: "d".repeat(64),
      toolName: "edit", reason: "Waiting for an edit approval", summary: "Edit src/a.ts",
      state: "PENDING", createdAt: new Date(Date.now() - 30_000).toISOString(),
    });
    const report = x.watchdog.observe();
    assert.equal(report.signals.some((signal) => signal.kind === "EXCESSIVE_WAIT"), true);
    assert.equal(report.incidents.length, 1);
    const incident = report.incidents[0];
    assert.ok(incident);
    assert.equal(incident.safePaused, true);
    assert.equal(x.store.getTask(x.ticket.id).state, "PAUSED");
  });

  it("detects repeated no-progress repairs and stale running assignments", () => {
    const x = fixture();
    const { assignment } = activate(x.store, x.ticket.id, 20_000);
    for (let round = 1; round <= 3; round += 1) {
      x.store.recordRepairAttempt({
        ticketId: x.ticket.id, assignmentId: assignment.id, finalHead: "b".repeat(40),
        failureSignature: "same failure", progressDigest: "same progress", failureSummary: "No file change",
      });
    }
    const report = x.watchdog.observe();
    const kinds = report.signals.map((signal) => signal.kind);
    assert.equal(kinds.includes("LOOP"), true);
    assert.equal(kinds.includes("STALL"), true);
    assert.equal(x.store.getTask(x.ticket.id).state, "PAUSED");
    assert.equal(report.incidents.every((incident) => incident.ticketId === x.ticket.id), true);
  });

  it("has no approval, resume, delivery, or external-write capability", () => {
    const x = fixture();
    const prototype = Object.getPrototypeOf(x.watchdog) as object;
    const names = [...Object.getOwnPropertyNames(prototype), ...Object.getOwnPropertyNames(x.watchdog)];
    assert.equal(names.some((name) => /approve|resume|cancel|deliver|dispatch|push|outbox|send|credential/i.test(name)), false);
    assert.equal(typeof (x.watchdog as unknown as Record<string, unknown>).observe, "function");
  });
});
