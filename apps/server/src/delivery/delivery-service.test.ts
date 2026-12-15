import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMandate, sha256, type CheckRun, type ReviewerReport, type SourceEvent, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import type { ModelBroker } from "../broker/model-broker.js";
import { loadConfig, type SuperAgentConfig } from "../config.js";
import { Store } from "../store/store.js";
import type { WorkerControl } from "../worker/worker-client.js";
import { WorkspaceManager } from "../workspace/workspace-manager.js";
import { DeliveryService } from "./delivery-service.js";
import type { MemoryFacade } from "../memory/semantic-memory.js";
import type { SharedMemoryLike, SharedMemoryRetainInput } from "../memory/shared-memory.js";

async function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-delivery-audit-"));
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
    { id: "background", label: "Background", executable: process.execPath, args: ["background.js"], timeoutMs: 30000, verifyOnDelivery: false },
  ], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 as const };
  const store = new Store(path.join(root, "var", "data", "control.db"));
  const event: SourceEvent = { id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement a scoped delivery", metadata: {} };
  const ticket = store.receiveEvent(event);
  store.saveProposal(ticket.id, { goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check", "background"], acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Edit", "Check"] });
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
  const delivery = new DeliveryService(config, store, workspaces, {} as WorkerControl, { revokeTicket: () => {} } as unknown as ModelBroker);
  return { store, delivery, ticket, candidate };
}

describe("delivered evidence audit", () => {
  it("revokes DELIVERED and invalidates evidence after a one-byte final workspace change", async () => {
    const { store, delivery, ticket, candidate } = await fixture();
    try {
      await delivery.auditDelivered();
      assert.equal(store.getTask(ticket.id).state, "DELIVERED");
      writeFileSync(path.join(candidate.finalPath, "src", "a.txt"), "delivereX\n");
      await delivery.auditDelivered();
      assert.equal(store.getTask(ticket.id).state, "FAILED");
      assert.ok(store.listEvidence(ticket.id).every((item) => !item.valid));
      assert.equal(store.getReviewReport(ticket.id), null);
      assert.ok(store.listEvents(ticket.id).some((event) => event.type === "delivery_invalidated"));
    } finally {
      store.close();
    }
  });

  it("closes the Assignment when finalization fails", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "superagent-delivery-failure-"));
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, "config", "projects.yaml"), "schemaVersion: \"0.1\"\nprojects: []\n");
    const config = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var") } });
    const project = { id: "demo", name: "Demo", sourcePath: root, policyVersion: "v1", allowedRoots: ["src"], commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 as const };
    config.projects.push(project);
    const store = new Store(path.join(root, "var", "data", "control.db"));
    try {
      const event: SourceEvent = { id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Exercise finalization failure cleanup", metadata: {} };
      const ticket = store.receiveEvent(event);
      store.saveProposal(ticket.id, { goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Edit", "Check"] });
      const contract: TaskContract = {
        schemaVersion: "0.1", ticketId: ticket.id, projectId: project.id, goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: project.commands,
        acceptance: [{ id: "A1", text: "Check passes", required: true }], baseCommit: "a".repeat(40), policyVersion: project.policyVersion,
        budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
        model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
      };
      const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
      store.saveContractAndQueue(mandate);
      const assignment = store.createAssignment(ticket.id, mandate.mandateId);
      const workspaces = { createCandidate: async () => { throw new Error("fixture candidate failure"); } } as unknown as WorkspaceManager;
      const delivery = new DeliveryService(config, store, workspaces, {} as WorkerControl, { revokeTicket: () => {} } as unknown as ModelBroker);
      await delivery.begin(ticket.id, async () => {});
      assert.equal(store.getTask(ticket.id).state, "FAILED");
      assert.equal(store.getTask(ticket.id).activeAssignmentId, null);
      assert.equal(store.getAssignment(assignment.id).state, "FAILED");
      assert.equal(store.hasActiveAssignment(), false);
    } finally {
      store.close();
    }
  });
});

// CARD-REVIEWER-JSON: a real delivery failed after every raw check passed because the Reviewer's
// otherwise complete report was missing one closing brace. The repair must never manufacture a
// verdict, and the re-ask must stay bound to the same evidence and fire at most once.
async function reviewFixture(options: { memory?: MemoryFacade; sharedMemory?: SharedMemoryLike } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-review-retry-"));
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  writeFileSync(path.join(source, "src", "a.txt"), "base\n");
  for (const args of [["init"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@localhost"], ["add", "src/a.txt"], ["commit", "-m", "base"]]) {
    execFileSync("git", args, { cwd: source });
  }
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "projects.yaml"), "schemaVersion: \"0.1\"\nprojects: []\n");
  const config: SuperAgentConfig = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var") } });
  const project = {
    id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
    activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 as const,
  };
  config.projects.push(project);
  const store = new Store(path.join(root, "var", "data", "control.db"));
  const event: SourceEvent = { id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Deliver a scoped change", metadata: {} };
  const ticket = store.receiveEvent(event);
  store.saveProposal(ticket.id, { goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Edit", "Check"] });
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: project.id, goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: project.commands,
    acceptance: [{ id: "A1", text: "Check passes", required: true }], baseCommit, policyVersion: project.policyVersion,
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId);
  const workspaces = new WorkspaceManager(config);
  const prepared = await workspaces.prepare(mandate, project);
  writeFileSync(path.join(prepared.workspacePath, "src", "a.txt"), "delivered\n");

  const reviewPrompts: string[] = [];
  const tokens: string[] = [];
  let stops = 0;
  const worker = {
    stop: async () => { stops += 1; return { acknowledged: true as const }; },
    verify: async (input: Parameters<WorkerControl["verify"]>[0]) => ({
      checkRunId: input.checkRunId, commandId: input.commandId, status: "PASS" as const, exitCode: 0,
      output: "v24.0.0\n", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
      runtimeDigest: sha256("fixture-runtime"),
    }),
    review: async (input: Parameters<WorkerControl["review"]>[0]) => { reviewPrompts.push(input.prompt); return { acknowledged: true as const }; },
  } as unknown as WorkerControl;
  const broker = {
    port: 4321,
    issueToken: () => { const token = randomUUID(); tokens.push(token); return { token, expiresAt: new Date(Date.now() + 60_000).toISOString() }; },
    revokeTicket: () => {},
  } as unknown as ModelBroker;
  const delivery = new DeliveryService(config, store, workspaces, worker, broker, options.memory ?? null, options.sharedMemory ?? null);
  await delivery.begin(ticket.id, async () => {});
  const runs = store.listCheckRuns(ticket.id);
  const run = runs.at(-1);
  assert.ok(run, "fixture produced no raw check run");
  const report: ReviewerReport = { schemaVersion: "0.1", ticketId: ticket.id, finalHead: run.finalHead, finalTree: run.finalTree, checkRunIds: [run.id], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "Raw check exited 0." }], issues: [] };
  return {
    store, delivery, workspaces, ticket, assignment, report, reviewPrompts, tokens,
    stopCount: () => stops,
  };
}

describe("Reviewer report transport repair", () => {
  it("delivers a complete report whose only defect is a missing closing brace, without a re-ask", async () => {
    const f = await reviewFixture();
    try {
      assert.equal(f.store.getTask(f.ticket.id).state, "REVIEWING");
      await f.delivery.complete(f.ticket.id, JSON.stringify(f.report).slice(0, -1));
      assert.equal(f.store.getTask(f.ticket.id).state, "DELIVERED");
      assert.equal(f.reviewPrompts.length, 1);
      assert.equal(f.stopCount(), 0);
      const received = f.store.listEvents(f.ticket.id).filter((event) => event.type === "review_report_received");
      assert.equal(received.length, 1);
      const data = received[0]!.data as { closedDelimiters?: string[]; reviewAttempt?: number };
      assert.deepEqual(data.closedDelimiters, ["}"]);
      assert.equal(data.reviewAttempt, undefined);
      assert.equal(f.store.listEvents(f.ticket.id).some((event) => event.type === "review_report_unparseable"), false);
    } finally {
      f.store.close();
    }
  });

  it("re-asks the same bound Reviewer once when the report cannot be parsed at all", async () => {
    const f = await reviewFixture();
    try {
      // A dangling comma means a value is absent, so the delimiter repair must refuse it.
      await f.delivery.complete(f.ticket.id, `${JSON.stringify(f.report).slice(0, -1)},`);
      assert.equal(f.store.getTask(f.ticket.id).state, "REVIEWING");
      assert.equal(f.store.getTask(f.ticket.id).activeAssignmentId, f.assignment.id);
      assert.equal(f.reviewPrompts.length, 2);
      assert.equal(f.stopCount(), 1);
      assert.equal(f.tokens.length, 2);
      assert.notEqual(f.tokens[0], f.tokens[1]);

      const first = JSON.parse(f.reviewPrompts[0]!) as Record<string, unknown>;
      const second = JSON.parse(f.reviewPrompts[1]!) as Record<string, unknown>;
      assert.equal(first.retryNotice, undefined);
      assert.match(String(second.retryNotice), /not parseable JSON/);
      assert.equal(second.attempt, undefined);
      delete second.retryNotice;
      assert.deepEqual(second, first);

      const dispatched = f.store.listEvents(f.ticket.id).filter((event) => event.type === "review_dispatched");
      assert.equal(dispatched.length, 2);
      const firstData = dispatched[0]!.data as { profileId: string; executor: string };
      const retryData = dispatched[1]!.data as { attempt?: number; finalHead: string; finalTree: string; profileId: string; executor: string };
      assert.equal(retryData.attempt, 2);
      assert.equal(retryData.finalHead, f.report.finalHead);
      assert.equal(retryData.finalTree, f.report.finalTree);
      assert.equal(retryData.profileId, firstData.profileId);
      assert.equal(retryData.executor, firstData.executor);
      assert.ok(f.store.listEvents(f.ticket.id).some((event) => event.type === "review_report_unparseable"));

      await f.delivery.complete(f.ticket.id, JSON.stringify(f.report));
      assert.equal(f.store.getTask(f.ticket.id).state, "DELIVERED");
      const received = f.store.listEvents(f.ticket.id).filter((event) => event.type === "review_report_received");
      assert.equal(received.length, 1);
      assert.equal((received[0]!.data as { reviewAttempt?: number }).reviewAttempt, 2);
    } finally {
      f.store.close();
    }
  });

  it("fails the ticket when the re-asked report is still unparseable", async () => {
    const f = await reviewFixture();
    try {
      const unparseable = `${JSON.stringify(f.report).slice(0, -1)},`;
      await f.delivery.complete(f.ticket.id, unparseable);
      await f.delivery.complete(f.ticket.id, unparseable);
      assert.equal(f.reviewPrompts.length, 2);
      assert.equal(f.store.getTask(f.ticket.id).state, "FAILED");
      assert.equal(f.store.getTask(f.ticket.id).activeAssignmentId, null);
      assert.equal(f.store.getAssignment(f.assignment.id).state, "FAILED");
      assert.equal(f.store.getReviewReport(f.ticket.id), null);
      assert.ok(f.store.listEvidence(f.ticket.id).every((item) => !item.valid));
      assert.ok(f.store.listEvents(f.ticket.id).some((event) => event.type === "review_failed"));
    } finally {
      f.store.close();
    }
  });

  it("does not spend a re-ask when the final workspace moved under the Reviewer", async () => {
    const f = await reviewFixture();
    try {
      writeFileSync(path.join(f.workspaces.finalPath(f.ticket.id), "src", "a.txt"), "tampered\n");
      await f.delivery.complete(f.ticket.id, `${JSON.stringify(f.report).slice(0, -1)},`);
      assert.equal(f.reviewPrompts.length, 1);
      assert.equal(f.store.getTask(f.ticket.id).state, "FAILED");
      assert.equal(f.store.listEvents(f.ticket.id).some((event) => event.type === "review_report_unparseable"), false);
    } finally {
      f.store.close();
    }
  });
});

// Hindsight integration: a delivered Ticket leaves a short non-secret summary in the semantic bank when
// the flag is on, and the delivery verdict never depends on that optional write.
describe("delivered summary retention", () => {
  type RetainInput = Parameters<MemoryFacade["retain"]>[0];
  type RetainOutcome = Awaited<ReturnType<MemoryFacade["retain"]>>;

  it("retains one project-scoped summary only when the hindsight flag is on", async () => {
    const retained: RetainInput[] = [];
    const memory = { retain: async (input: RetainInput): Promise<RetainOutcome> => {
      retained.push(input);
      return { record: { externalId: `pi-superagent-${input.projectId}-${input.sourceRefId}`, projectId: input.projectId, summary: input.summary, sourceRefId: input.sourceRefId, score: null }, available: true, reason: null };
    } } as unknown as MemoryFacade;
    const f = await reviewFixture({ memory });
    try {
      f.store.setFeatureFlag("hindsight", true);
      await f.delivery.complete(f.ticket.id, JSON.stringify(f.report));
      assert.equal(f.store.getTask(f.ticket.id).state, "DELIVERED");
      assert.equal(retained.length, 1);
      assert.equal(retained[0]!.projectId, "demo");
      assert.equal(retained[0]!.ticketId, f.ticket.id);
      assert.equal(retained[0]!.dataCategory, "task");
      assert.match(retained[0]!.summary, /was delivered/);
      assert.match(retained[0]!.summary, /Reviewer overall: PASS/);
      assert.ok(f.store.listEvents(f.ticket.id).some((event) => event.type === "semantic_memory_retained"));
    } finally {
      f.store.close();
    }
  });

  it("keeps the delivery standing when the provider is unavailable, and records the skip", async () => {
    const memory = { retain: async (): Promise<RetainOutcome> => ({ record: null, available: false, reason: "provider down" }) } as unknown as MemoryFacade;
    const f = await reviewFixture({ memory });
    try {
      f.store.setFeatureFlag("hindsight", true);
      await f.delivery.complete(f.ticket.id, JSON.stringify(f.report));
      assert.equal(f.store.getTask(f.ticket.id).state, "DELIVERED");
      const skipped = f.store.listEvents(f.ticket.id).filter((event) => event.type === "semantic_memory_retain_skipped");
      assert.equal(skipped.length, 1);
      assert.match(skipped[0]!.message, /provider down/);
    } finally {
      f.store.close();
    }
  });

  it("sends nothing at all while the hindsight flag is off", async () => {
    let calls = 0;
    const memory = { retain: async (): Promise<RetainOutcome> => { calls += 1; return { record: null, available: false, reason: "never called" }; } } as unknown as MemoryFacade;
    const f = await reviewFixture({ memory });
    try {
      await f.delivery.complete(f.ticket.id, JSON.stringify(f.report));
      assert.equal(f.store.getTask(f.ticket.id).state, "DELIVERED");
      assert.equal(calls, 0, "a disabled flag must not reach the provider");
      assert.equal(f.store.listEvents(f.ticket.id).some((event) => event.type.startsWith("semantic_memory")), false);
    } finally {
      f.store.close();
    }
  });

  it("also writes the delivered summary to the shared bank as the executor role", async () => {
    const retained: SharedMemoryRetainInput[] = [];
    const memory = { retain: async (input: RetainInput): Promise<RetainOutcome> => ({
      record: { externalId: `pi-superagent-${input.projectId}-${input.sourceRefId}`, projectId: input.projectId, summary: input.summary, sourceRefId: input.sourceRefId, score: null },
      available: true, reason: null,
    }) } as unknown as MemoryFacade;
    const sharedMemory: SharedMemoryLike = {
      async retain(input) {
        retained.push(input);
        return { record: { externalId: `shared-${input.sourceRefId}`, projectId: input.projectId, summary: input.summary, sourceRefId: input.sourceRefId, score: null }, available: true, reason: null };
      },
      async recall() { return { records: [], available: true, reason: null }; },
    };
    const f = await reviewFixture({ memory, sharedMemory });
    try {
      f.store.setFeatureFlag("hindsight", true);
      await f.delivery.complete(f.ticket.id, JSON.stringify(f.report));
      assert.equal(f.store.getTask(f.ticket.id).state, "DELIVERED");
      assert.equal(retained.length, 1);
      assert.deepEqual({ projectId: retained[0]!.projectId, ticketId: retained[0]!.ticketId, role: retained[0]!.role, dataCategory: retained[0]!.dataCategory, sourceRefId: retained[0]!.sourceRefId }, {
        projectId: "demo", ticketId: f.ticket.id, role: "executor", dataCategory: "task", sourceRefId: f.ticket.id,
      });
      assert.match(retained[0]!.summary, /was delivered/);
      assert.equal(f.store.listEvents(f.ticket.id).filter((item) => item.type === "shared_memory_retained").length, 1);
    } finally {
      f.store.close();
    }
  });

  it("records a skipped shared-bank write without changing the delivery", async () => {
    const memory = { retain: async (input: RetainInput): Promise<RetainOutcome> => ({
      record: { externalId: `pi-superagent-${input.projectId}-${input.sourceRefId}`, projectId: input.projectId, summary: input.summary, sourceRefId: input.sourceRefId, score: null },
      available: true, reason: null,
    }) } as unknown as MemoryFacade;
    const sharedMemory: SharedMemoryLike = {
      async retain() { return { record: null, available: false, reason: "shared provider down" }; },
      async recall() { return { records: [], available: false, reason: "shared provider down" }; },
    };
    const f = await reviewFixture({ memory, sharedMemory });
    try {
      f.store.setFeatureFlag("hindsight", true);
      await f.delivery.complete(f.ticket.id, JSON.stringify(f.report));
      assert.equal(f.store.getTask(f.ticket.id).state, "DELIVERED");
      const skipped = f.store.listEvents(f.ticket.id).filter((event) => event.type === "shared_memory_retain_skipped");
      assert.equal(skipped.length, 1);
      assert.match(skipped[0]!.message, /shared provider down/);
    } finally {
      f.store.close();
    }
  });
});
