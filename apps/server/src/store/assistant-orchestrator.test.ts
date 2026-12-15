import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SourceEvent } from "@superagent/contracts";
import { afterEach, describe, it } from "vitest";
import { MIGRATIONS, } from "./schema.js";
import { Store } from "./store.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "superagent-plan-store-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store };
}

function ticket(store: Store, projectId = "demo"): string {
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: projectId, receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement a small testable feature", metadata: {},
  };
  return store.receiveEvent(event).id;
}

function session(store: Store, actor = "Administrator", projectId: string | null = null): string {
  return store.openAssistantSession({
    scope: projectId ? "project" : "global", ...(projectId ? { projectId } : {}), actor,
    registeredProjectIds: ["demo", "other"],
  }).id;
}

function planSteps() {
  return [
    { stepKey: "implement", title: "Implement", instruction: "Implement the requested change in the codebase.", purpose: "implementation" as const, dependsOn: [] },
    { stepKey: "verify", title: "Verify", instruction: "Run the checks and report the outcome clearly.", purpose: "verification" as const, dependsOn: ["implement"] },
  ];
}

describe("assistant plan schema (migration 23)", () => {
  it("applies v23 and v24 on a fresh database: plan tables exist and both assistant flags start on", () => {
    const { store } = fixture();
    const versions = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => Number((row as { version: number }).version));
    assert.ok(versions.includes(23));
    assert.ok(versions.includes(24));
    for (const table of ["assistant_plans", "assistant_plan_steps", "assistant_plan_events"]) {
      assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `${table} must exist`);
    }
    assert.equal(store.getFeatureFlags().assistant, true);
    assert.equal(store.getFeatureFlags().assistantOrchestrator, true);
  });

  it("upgrades an existing v22 database forward-only without touching existing rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-v22-upgrade-"));
    const file = join(directory, "control.db");
    let legacy: DatabaseSync | undefined;
    try {
      legacy = new DatabaseSync(file);
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (const migration of MIGRATIONS.filter((entry) => entry.version <= 22)) {
        legacy.exec(migration.sql);
        legacy.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
      }
      try {
        legacy.exec("CREATE TABLE assistant_plans(id TEXT PRIMARY KEY)");
        legacy.exec("DROP TABLE assistant_plans");
      } catch { /* v22 never created these tables */ }
      legacy.close();
    } catch (error) {
      legacy?.close();
      throw error;
    }
    const store = new Store(file);
    cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
    assert.ok(store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=23").get());
    assert.ok(store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=24").get());
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_plan_steps'").get());
    assert.equal(store.getFeatureFlags().assistant, true);
    assert.equal(store.getFeatureFlags().assistantOrchestrator, true);
  });

  it("keeps an operator's switch-off across reopen: v24 only turns the flags on once", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-v24-once-"));
    const file = join(directory, "control.db");
    let reopened: Store | undefined;
    try {
      const first = new Store(file);
      first.setFeatureFlag("assistant", false);
      first.setFeatureFlag("assistantOrchestrator", false);
      first.close();
      reopened = new Store(file);
      assert.equal(reopened.getFeatureFlags().assistant, false);
      assert.equal(reopened.getFeatureFlags().assistantOrchestrator, false);
    } finally {
      reopened?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("assistant plan store", () => {
  it("creates a plan with PENDING steps and a plan_created event, then reads it back by owner", () => {
    const { store } = fixture();
    const sessionId = session(store);
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship the feature", summary: "Two steps.",
      steps: planSteps(),
    });
    assert.equal(plan.status, "ACTIVE");
    assert.deepEqual(steps.map((step) => [step.seq, step.stepKey, step.status, step.dependsOn]), [
      [1, "implement", "PENDING", []], [2, "verify", "PENDING", ["implement"]],
    ]);
    assert.deepEqual(store.getAssistantPlan(plan.id, "Administrator")?.id, plan.id);
    assert.equal(store.getAssistantPlan(plan.id, "Other"), null);
    assert.deepEqual(store.listAssistantPlans("Administrator", "demo").map((item) => item.id), [plan.id]);
    assert.deepEqual(store.listAssistantPlans("Administrator", "other"), []);
    assert.deepEqual(store.listAssistantPlans("Other"), []);
    assert.deepEqual(store.listActiveAssistantPlans().map((item) => item.id), [plan.id]);
    const events = store.listAssistantPlanEvents(plan.id);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, "plan_created");
    assert.deepEqual(events[0]!.data, { projectId: "demo", stepKeys: ["implement", "verify"] });
  });

  it("refuses malformed plans: size, key, duplicates, unknown, self and cyclic dependencies", () => {
    const { store } = fixture();
    const sessionId = session(store);
    const base = { sessionId, projectId: "demo", actor: "Administrator", title: "T", summary: "" };
    const step = (key: string, dependsOn: string[] = []) => ({
      stepKey: key, title: "Step", instruction: "Do the requested work correctly.", purpose: "implementation" as const, dependsOn,
    });
    assert.throws(() => store.createAssistantPlan({ ...base, steps: [] }), /1-7 steps/);
    assert.throws(() => store.createAssistantPlan({ ...base, steps: Array.from({ length: 8 }, (_, index) => step(`s${index}`)) }), /1-7 steps/);
    assert.throws(() => store.createAssistantPlan({ ...base, steps: [step("BadKey")] }), /step key is invalid/);
    assert.throws(() => store.createAssistantPlan({ ...base, steps: [step("a"), step("a")] }), /duplicated/);
    assert.throws(() => store.createAssistantPlan({ ...base, steps: [step("a", ["missing"])] }), /unknown step/);
    assert.throws(() => store.createAssistantPlan({ ...base, steps: [step("a", ["a"])] }), /cannot depend on itself/);
    assert.throws(() => store.createAssistantPlan({ ...base, steps: [step("a", ["b"]), step("b", ["a"])] }), /cycle/);
    assert.throws(() => store.createAssistantPlan({ ...base, steps: [{ ...step("a"), instruction: "short" }] }), /8-2000 characters/);
    assert.equal(store.listAssistantPlans("Administrator").length, 0);
    assert.equal(store.listAssistantPlanEvents("missing").length, 0);
  });

  it("keeps one Ticket bound to at most one step through the partial unique index", () => {
    const { store } = fixture();
    const sessionId = session(store);
    const first = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "One", summary: "", steps: planSteps(),
    });
    const second = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Two", summary: "", steps: planSteps(),
    });
    const ticketId = ticket(store);
    store.updateAssistantPlanStep(first.steps[0]!.id, { ticketId });
    assert.throws(() => store.updateAssistantPlanStep(second.steps[0]!.id, { ticketId }), /UNIQUE constraint failed/);
    // Many steps may still have no Ticket (NULLs stay distinct).
    assert.equal(store.listAssistantPlanSteps(first.plan.id).filter((step) => step.ticketId === null).length, 1);
  });

  it("cancels a plan by skipping only undispatched steps and leaving in-flight Tickets alone", () => {
    const { store } = fixture();
    const sessionId = session(store);
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Cancel me", summary: "", steps: planSteps(),
    });
    const ticketId = ticket(store);
    store.updateAssistantPlanStep(steps[0]!.id, { status: "AWAITING_APPROVAL", ticketId });
    const cancelled = store.cancelAssistantPlan(plan.id, "Administrator");
    assert.equal(cancelled.plan.status, "CANCELLED");
    assert.equal(cancelled.skippedSteps, 1);
    assert.deepEqual(store.listAssistantPlanSteps(plan.id).map((step) => [step.status, step.ticketId]), [
      ["AWAITING_APPROVAL", ticketId], ["SKIPPED", null],
    ]);
    assert.equal(store.getTask(ticketId).state, "DRAFT", "an in-flight Ticket is not cancelled with the plan");
    const events = store.listAssistantPlanEvents(plan.id);
    assert.equal(events.at(-1)!.type, "plan_cancelled");
    assert.deepEqual(events.at(-1)!.data, { skippedSteps: 1 });
    // Cancelling again is harmless; another actor cannot cancel at all.
    assert.equal(store.cancelAssistantPlan(plan.id, "Administrator").skippedSteps, 0);
    assert.throws(() => store.cancelAssistantPlan(plan.id, "Other"), /not found/);
    store.cancelAssistantPlan(plan.id, "Administrator");
    assert.equal(store.listActiveAssistantPlans().length, 0);
  });

  it("refuses to cancel a terminal plan", () => {
    const { store } = fixture();
    const sessionId = session(store);
    const { plan } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Done", summary: "", steps: planSteps(),
    });
    store.setAssistantPlanStatus(plan.id, "COMPLETED");
    assert.throws(() => store.cancelAssistantPlan(plan.id, "Administrator"), /already COMPLETED/);
  });

  it("aggregates assistant tickets, plans, steps and shared-category usage for stats", () => {
    const { store } = fixture();
    const sessionId = session(store);
    const digest = "a".repeat(64);
    const fromMessage = ticket(store, "demo");
    const fromPlanA = ticket(store, "demo");
    const fromPlanB = ticket(store, "other");
    store.updateTask(fromMessage, { state: "DELIVERED" });
    store.updateTask(fromPlanA, { state: "FAILED" });
    store.updateTask(fromPlanB, { state: "AWAITING_CONFIRMATION" });
    store.appendAssistantMessage({
      sessionId, actor: "Administrator", role: "user", kind: "text", content: "make a task", contextDigest: digest,
    });
    store.appendAssistantMessage({
      sessionId, actor: "Administrator", role: "assistant", kind: "task_created", content: "created", ticketId: fromMessage, contextDigest: digest,
    });
    const planA = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Plan A", summary: "", steps: planSteps(),
    });
    store.updateAssistantPlanStep(planA.steps[0]!.id, { status: "FAILED", ticketId: fromPlanA });
    const planB = store.createAssistantPlan({
      sessionId, projectId: "other", actor: "Administrator", title: "Plan B", summary: "", steps: planSteps().slice(0, 1),
    });
    store.updateAssistantPlanStep(planB.steps[0]!.id, { status: "AWAITING_APPROVAL", ticketId: fromPlanB });
    store.setAssistantPlanStatus(planB.plan.id, "CANCELLED");
    const now = new Date();
    const old = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    store.db.prepare(`INSERT INTO system_usage_records(category, request_id, attempt, input, output, cache_read, cache_write, total, simulated, created_at)
      VALUES (?, 'req-1', 1, 100, 50, 0, 0, 150, 0, ?), (?, 'req-2', 1, 10, 5, 0, 0, 15, 0, ?), ('assistant', 'req-old', 1, 1, 1, 0, 0, 999, 0, ?), ('router', 'req-3', 1, 9, 9, 0, 0, 18, 0, ?)`)
      .run("assistant", now.toISOString(), "assistant", now.toISOString(), old, now.toISOString());

    const all = store.getAssistantTaskStats("Administrator", null, now);
    assert.deepEqual({ total: all.tickets.total, delivered: all.tickets.delivered, failed: all.tickets.failed, active: all.tickets.active }, {
      total: 3, delivered: 1, failed: 1, active: 1,
    });
    assert.equal(all.tickets.byState.DELIVERED, 1);
    assert.equal(all.plans.total, 2);
    assert.deepEqual({ active: all.plans.active, completed: all.plans.completed, failed: all.plans.failed, cancelled: all.plans.cancelled }, {
      active: 1, completed: 0, failed: 0, cancelled: 1,
    });
    assert.deepEqual(all.plans.stepsByStatus, { AWAITING_APPROVAL: 1, FAILED: 1, PENDING: 1 });
    assert.equal(all.assistant.sessions, 1);
    assert.equal(all.assistant.messages, 2);
    assert.equal(all.assistant.userMessages, 1);
    assert.equal(all.assistant.callsToday, 2);
    assert.equal(all.assistant.tokensToday, 165);
    assert.equal(all.assistant.tokensLast7Days, 165);
    assert.deepEqual(all.byProject, [
      { projectId: "demo", tickets: 2, active: 0, delivered: 1, failed: 1, plans: 1 },
      { projectId: "other", tickets: 1, active: 1, delivered: 0, failed: 0, plans: 1 },
    ]);

    const demo = store.getAssistantTaskStats("Administrator", "demo", now);
    assert.equal(demo.tickets.total, 2);
    assert.equal(demo.plans.total, 1);
    assert.equal(demo.byProject.length, 1);
    assert.equal(demo.assistant.sessions, 0, "scoped session count only counts sessions pinned to the project");
    assert.equal(store.getAssistantTaskStats("Other", null, now).tickets.total, 0);
  });
});
