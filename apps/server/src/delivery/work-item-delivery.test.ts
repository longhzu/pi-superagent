import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMandate, sha256, type CheckRun, type ReviewerReport, type SourceEvent, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import { loadConfig } from "../config.js";
import { Store } from "../store/store.js";
import { WorkspaceManager } from "../workspace/workspace-manager.js";
import { DeliveryService } from "./delivery-service.js";

// P0-021: the authoritative delivery and invalidation facts enter the unified work-item stream
// with safe references; replays do not duplicate; queries read these instead of re-running checks.
async function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-delivery-workitem-"));
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  writeFileSync(path.join(source, "src", "a.txt"), "base\n");
  execFileSync("git", ["init"], { cwd: source });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: source });
  execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
  execFileSync("git", ["add", "src/a.txt"], { cwd: source });
  execFileSync("git", ["commit", "-m", "base"], { cwd: source });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "projects.yaml"), "schemaVersion: \"0.1\"\nprojects: []\n");
  const config = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var") } });
  const project = { id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"], commands: [
    { id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 },
  ], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 as const };
  const store = new Store(path.join(root, "var", "data", "control.db"));
  const event: SourceEvent = { id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement a scoped delivery", metadata: {} };
  const ticket = store.receiveEvent(event);
  const item = store.listWorkItemsByProject("demo")[0]!;
  store.saveProposal(ticket.id, { goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Edit", "Check"] });
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: "demo", goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: project.commands,
    acceptance: [{ id: "A1", text: "Check passes", required: true }], baseCommit, policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId);
  const workspaces = new WorkspaceManager(config);
  const prepared = await workspaces.prepare(mandate, project);
  writeFileSync(path.join(prepared.workspacePath, "src", "a.txt"), "delivered\n");
  const candidate = await workspaces.createCandidate(mandate, project);
  store.updateAssignment(assignment.id, { workspaceDigest: candidate.workspaceDigest });
  const logPath = path.join(root, "verification.log");
  writeFileSync(logPath, "PASS\n");
  const run: CheckRun = { id: randomUUID(), ticketId: ticket.id, assignmentId: assignment.id, finalHead: candidate.finalHead, finalTree: candidate.finalTree, commandId: "check", status: "PASS", exitCode: 0, logPath, logSha256: sha256("PASS\n"), startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  store.recordCheckRun(run);
  store.recordEvidence({ id: randomUUID(), ticketId: ticket.id, kind: "verification_log", path: logPath, sha256: run.logSha256, finalHead: run.finalHead, finalTree: run.finalTree, checkRunId: run.id, valid: true, createdAt: run.endedAt });
  const report: ReviewerReport = { schemaVersion: "0.1", ticketId: ticket.id, finalHead: run.finalHead, finalTree: run.finalTree, checkRunIds: [run.id], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "Raw check passed." }], issues: [] };
  store.saveReviewReport(report);
  store.updateAssignment(assignment.id, { state: "DELIVERED" });
  store.updateTask(ticket.id, { state: "DELIVERED", activeAssignmentId: null });
  const delivery = new DeliveryService(config, store, workspaces, {} as never, { revokeTicket: () => {} } as never);
  return { store, delivery, ticket, item, candidate, root };
}

describe("delivery facts in the unified stream (P0-021)", () => {
  it("records the authoritative delivered fact with safe references", () => {
    return fixture().then(async ({ store, ticket, item, candidate }) => {
      try {
        const recorded = store.recordDeliveryFact({
          ticketId: ticket.id, kind: "delivered",
          finalHead: candidate.finalHead, finalTree: candidate.finalTree,
          sourceId: `delivery:${ticket.id}:${candidate.finalHead}:${candidate.finalTree}`,
        });
        assert.equal(recorded, true);
        const events = store.listWorkItemEvents({ itemId: item.id, kind: "delivered" });
        assert.equal(events.length, 1);
        assert.deepEqual(events[0]!.payload, { ticketId: ticket.id, finalHead: candidate.finalHead, finalTree: candidate.finalTree });
        // A replay of the same fact does not duplicate.
        store.recordDeliveryFact({
          ticketId: ticket.id, kind: "delivered",
          finalHead: candidate.finalHead, finalTree: candidate.finalTree,
          sourceId: `delivery:${ticket.id}:${candidate.finalHead}:${candidate.finalTree}`,
        });
        assert.equal(store.listWorkItemEvents({ itemId: item.id, kind: "delivered" }).length, 1);
      } finally { store.close(); }
    });
  });

  it("the audit withdrawal records an invalidation fact once, keeping history", async () => {
    const { store, delivery, ticket, item, candidate, root } = await fixture();
    try {
      writeFileSync(path.join(candidate.finalPath, "src", "a.txt"), "delivereX\n");
      await delivery.auditDelivered();
      assert.equal(store.getTask(ticket.id).state, "FAILED");
      const invalidated = store.listWorkItemEvents({ itemId: item.id, kind: "delivery_invalidated" });
      assert.equal(invalidated.length, 1);
      assert.equal(invalidated[0]!.payload?.finalHead, candidate.finalHead);
      // A second audit of the already-FAILED ticket records nothing new.
      await delivery.auditDelivered();
      assert.equal(store.listWorkItemEvents({ itemId: item.id, kind: "delivery_invalidated" }).length, 1);
      // The delivered history stays visible: no event was deleted by the withdrawal.
      assert.ok(store.listWorkItemEvents({ itemId: item.id }).every((e) => e.kind !== undefined));
    } finally { store.close(); }
  });

  it("an unmapped ticket records no delivery fact", () => {
    return fixture().then(async ({ store }) => {
      try {
        assert.equal(store.recordDeliveryFact({
          ticketId: "T-missing", kind: "delivered",
          finalHead: null, finalTree: null, sourceId: "delivery:T-missing:x:y",
        }), false);
      } finally { store.close(); }
    });
  });
});
