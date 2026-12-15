import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMandate, type SourceEvent, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import { FULL_ACCESS_AUTO_PRINCIPAL, Store } from "./store.js";

function event(receivedAt = new Date().toISOString(), metadata: Record<string, unknown> = { createdBy: "assistant" }): SourceEvent {
  return {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt,
    actor: { id: "assistant", displayName: "Assistant" }, requestText: "Full-access fixture", metadata,
  };
}

function contract(ticketId: string, fullAccess: boolean): TaskContract {
  return {
    schemaVersion: "0.1", ticketId, projectId: "demo", goal: "Exercise the full-access grant", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [],
    acceptance: [{ id: "A1", text: "Check passes", required: true }], baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: fullAccess, productionAccess: fullAccess,
  };
}

function queueTicket(store: Store, receivedAt?: string): string {
  const task = store.receiveEvent(event(receivedAt));
  store.saveProposal(task.id, {
    goal: "Exercise the full-access grant", audience: "Operators", includedScope: ["src"], excludedScope: [],
    allowedRoots: ["src"], commandIds: [], acceptance: [{ id: "A1", text: "Check passes", required: true }],
    risks: [], ambiguities: [], steps: ["Check"],
  });
  return task.id;
}

function start(store: Store, ticketId: string, principal: string, fullAccess = true): void {
  store.saveContractAndQueue(createMandate({
    mandateId: randomUUID(), contract: contract(ticketId, fullAccess),
    confirmedBy: principal, confirmedAt: new Date().toISOString(),
  }));
}

describe("persistent full-access grant", () => {
  it("is off by default, bumps the epoch on enable, resets the counter and survives a reopen", () => {
    const file = join(mkdtempSync(join(tmpdir(), "superagent-full-access-")), "control.db");
    let store = new Store(file);
    try {
      assert.equal(store.getFullAccessGrant("demo").enabled, false);
      assert.equal(store.getFullAccessGrant("demo").epoch, 0);
      store.setFullAccessGrant("demo", true, "Administrator");
      const opened = store.getFullAccessGrant("demo");
      assert.equal(opened.enabled, true);
      assert.equal(opened.epoch, 1);
      assert.equal(opened.autoStartCount, 0);
      assert.equal(opened.enabledBy, "Administrator");
      assert.throws(() => store.setFullAccessGrant("demo", true, "Router"), /human principal/);
      store.setFullAccessGrant("demo", false, "Administrator");
      assert.equal(store.getFullAccessGrant("demo").enabled, false);
      store.setFullAccessGrant("demo", true, "Administrator");
      assert.equal(store.getFullAccessGrant("demo").epoch, 2);
      assert.deepEqual(store.listFullAccessAudit("demo").map((entry) => entry.action), ["ENABLED", "DISABLED", "ENABLED"]);
      store.close();
      store = new Store(file);
      assert.equal(store.getFullAccessGrant("demo").enabled, true);
      assert.equal(store.getFullAccessGrant("demo").epoch, 2);
    } finally {
      store.close();
    }
  });
});

describe("authorized automatic start", () => {
  it("queues an assistant Ticket created inside the active epoch and records the automatic approval", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "superagent-full-access-")), "control.db"));
    try {
      store.setFeatureFlag("multiWorker", true);
      store.setFullAccessGrant("demo", true, "Administrator");
      const ticketId = queueTicket(store);
      start(store, ticketId, FULL_ACCESS_AUTO_PRINCIPAL);
      assert.equal(store.getTask(ticketId).state, "QUEUED");
      assert.equal(store.getFullAccessGrant("demo").autoStartCount, 1);
      const audit = store.listFullAccessAudit("demo")[0]!;
      assert.equal(audit.action, "AUTO_START");
      assert.equal(audit.ticketId, ticketId);
      assert.equal(audit.actor, FULL_ACCESS_AUTO_PRINCIPAL);
      assert.equal(audit.epoch, 1);
    } finally { store.close(); }
  });

  it("refuses every start the grant does not authorize", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "superagent-full-access-")), "control.db"));
    try {
      store.setFeatureFlag("multiWorker", true);
      const beforeGrant = queueTicket(store, new Date(Date.now() - 3_600_000).toISOString());
      store.setFullAccessGrant("demo", true, "Administrator");
      // A Ticket that predates the epoch is out of scope even with the machine principal.
      assert.throws(() => start(store, beforeGrant, FULL_ACCESS_AUTO_PRINCIPAL), /predates the active full-access epoch/);
      // The machine principal cannot approve an ordinary start.
      const ordinary = queueTicket(store);
      assert.throws(() => start(store, ordinary, FULL_ACCESS_AUTO_PRINCIPAL, false), /human operator allowlist/);
      // A human cannot mint a full-access start either; only the dedicated machine identity may.
      assert.throws(() => start(store, ordinary, "Administrator"), /dedicated automatic principal/);
      // A non-assistant source is never eligible.
      const foreign = store.receiveEvent({ ...event(), metadata: { createdBy: "operator" } });
      store.saveProposal(foreign.id, {
        goal: "External request", audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
        commandIds: [], acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Check"],
      });
      assert.throws(() => start(store, foreign.id, FULL_ACCESS_AUTO_PRINCIPAL), /assistant-created/);
      // Closing the grant stops new automatic starts but leaves the counter history intact.
      store.setFullAccessGrant("demo", false, "Administrator");
      const closed = queueTicket(store);
      assert.throws(() => start(store, closed, FULL_ACCESS_AUTO_PRINCIPAL), /closed or exhausted/);
      assert.equal(store.getFullAccessGrant("demo").autoStartCount, 0);
    } finally { store.close(); }
  });

  it("never exceeds three automatic starts per epoch", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "superagent-full-access-")), "control.db"));
    try {
      store.setFeatureFlag("multiWorker", true);
      store.setFullAccessGrant("demo", true, "Administrator");
      for (let index = 0; index < 3; index += 1) start(store, queueTicket(store), FULL_ACCESS_AUTO_PRINCIPAL);
      assert.equal(store.getFullAccessGrant("demo").autoStartCount, 3);
      assert.throws(() => start(store, queueTicket(store), FULL_ACCESS_AUTO_PRINCIPAL), /closed or exhausted/);
      // Re-opening starts a fresh epoch and a fresh allowance.
      store.setFullAccessGrant("demo", false, "Administrator");
      store.setFullAccessGrant("demo", true, "Administrator");
      assert.equal(store.getFullAccessGrant("demo").autoStartCount, 0);
      start(store, queueTicket(store), FULL_ACCESS_AUTO_PRINCIPAL);
      assert.equal(store.getFullAccessGrant("demo").autoStartCount, 1);
    } finally { store.close(); }
  });
});
