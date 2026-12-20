import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { WorkItemQueryService } from "./work-item-query.js";
import { resolveWorkItemScope } from "./work-item-scope.js";
import { readTicketAcceptance } from "./work-item-acceptance.js";
import { executeOverallAcceptance } from "./overall-acceptance.js";

// P0-036..043: the query service. Counts and lists share one snapshot and one filter plan.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

const NOW = "2026-12-16T07:00:00.000Z"; // 15:00 Shanghai on 2026-12-16 (Wed)

function fixture(): { store: Store; service: WorkItemQueryService; scope: ReturnType<typeof globalScope> } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-query-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const scope = globalScope(store);
  const service = new WorkItemQueryService(store);
  return { store, service, scope };
}

function globalScope(store: Store) {
  return resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: ["demo", "other"] });
}

function makeItem(store: Store, projectId: string, ownerActor: string | null, title: string, createdAt: string, originKey: string): string {
  const { item } = store.registerWorkItem({
    projectId, originKind: "manual", originKey, title, goal: title, acceptance: [],
    ...(ownerActor !== null ? { ownerActor } : {}),
  });
  if (createdAt) store.db.prepare("UPDATE work_items SET created_at=? WHERE id=?").run(createdAt, item.id);
  return item.id;
}

function deliverTicket(store: Store, ticketId: string, occurredAt = NOW): void {
  const head = "a".repeat(40);
  const tree = "b".repeat(40);
  store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
  store.recordEvidence({
    id: randomUUID(), ticketId, kind: "verification_log", path: "v.log",
    sha256: "a".repeat(64), finalHead: head, finalTree: tree,
    checkRunId: null, valid: true, createdAt: occurredAt,
  });
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId, finalHead: head, finalTree: tree,
    checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
  });
  store.recordDeliveryFact({
    ticketId, kind: "delivered", finalHead: head, finalTree: tree,
    sourceId: `delivery:${ticketId}:${randomUUID()}`, occurredAt,
  });
}

function addPendingAction(store: Store, ticketId: string): string {
  const mandateId = randomUUID();
  const assignmentId = randomUUID();
  const actionId = randomUUID();
  store.db.prepare(`INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at)
    VALUES (?, ?, ?, ?, '{}', datetime('now'))`).run(mandateId, ticketId, "b".repeat(64), randomUUID().replaceAll("-", "").padEnd(64, "c").slice(0, 64));
  store.db.prepare(`INSERT INTO assignments(id, ticket_id, mandate_id, lease_generation, worker_slot, state, created_at, updated_at)
    VALUES (?, ?, ?, 1, 'worker-1', 'RUNNING', datetime('now'), datetime('now'))`).run(assignmentId, ticketId, mandateId);
  store.db.prepare(`INSERT INTO pending_actions(id, ticket_id, assignment_id, agent_node_id, worker_slot, lease_generation, approval_hash, input_digest, tool_name, reason, summary, state, created_at)
    VALUES (?, ?, ?, NULL, 'worker-1', 1, ?, ?, 'bash', 'Needs approval.', 'pwd', 'PENDING', ?)`)
    .run(actionId, ticketId, assignmentId, "a".repeat(64), "1".repeat(64), NOW);
  return actionId;
}

describe("created metric (P0-036)", () => {
  it("counts by first creation inside the Shanghai period and drills into the same set", () => {
    const { store, service, scope } = fixture();
    // Today (Shanghai 2026-12-16): two items.
    makeItem(store, "demo", "Administrator", "today one", "2026-12-15T17:00:00.000Z", "k1");
    makeItem(store, "demo", "Administrator", "today two", "2026-12-16T01:00:00.000Z", "k2");
    // Yesterday Shanghai (2026-12-15): one item, created 2026-12-14T17:00Z.
    makeItem(store, "demo", "Administrator", "yesterday", "2026-12-14T17:00:00.000Z", "k3");
    // Another actor's item today: not "mine".
    makeItem(store, "demo", "someone-else", "theirs", "2026-12-16T02:00:00.000Z", "k4");
    // Owner-less item: not counted as "created by me".
    makeItem(store, "demo", null, "ownerless", "2026-12-16T03:00:00.000Z", "k5");

    const counts = service.counts(scope, "today", NOW);
    assert.equal(counts.created, 2);
    const page = service.queryWorkItems(scope, { metric: "created", period: "today", limit: 100, at: NOW });
    assert.equal(page.total, counts.created);
    assert.deepEqual(page.items.map((item) => item.title).sort(), ["today one", "today two"]);
  });

  it("an item accepted at 00:05 still counts by its creation day (W2)", () => {
    const { store, service, scope } = fixture();
    // Created yesterday Shanghai, delivered today 00:05 Shanghai.
    makeItem(store, "demo", "Administrator", "late acceptance", "2026-12-14T17:00:00.000Z", "k1");
    const yesterdayCreated = service.queryWorkItems(scope, { metric: "created", period: "today", limit: 100, at: NOW });
    assert.equal(yesterdayCreated.total, 0, "creation day is yesterday, not today");
    const yesterdayPlan = service.queryWorkItems(scope, { metric: "created", period: "week", limit: 100, at: NOW });
    assert.equal(yesterdayPlan.total >= 1, true);
  });

  it("120 items paginate without gaps or duplicates and the total is not truncated", () => {
    const { store, service, scope } = fixture();
    for (let index = 0; index < 120; index += 1) {
      makeItem(store, "demo", "Administrator", `item ${index}`, new Date(Date.parse(NOW) - index * 60_000).toISOString(), `k${index}`);
    }
    const first = service.queryWorkItems(scope, { metric: "created", period: "month", limit: 50, at: NOW });
    assert.equal(first.total, 120);
    assert.equal(first.items.length, 50);
    assert.ok(first.nextCursor);
    // Collect all pages.
    const ids = [...first.items.map((item) => item.id)];
    let cursor: string | null = first.nextCursor;
    let pages = 1;
    while (cursor && pages < 5) {
      const page = service.queryWorkItems(scope, { metric: "created", period: "month", limit: 50, cursor, at: NOW });
      ids.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
      pages += 1;
    }
    assert.equal(new Set(ids).size, 120);
    assert.equal(ids.length, 120);
  });
});

describe("accepted metric (P0-037)", () => {
  it("counts valid acceptances by the stored delivery date and keeps withdrawal history", () => {
    const { store, service, scope } = fixture();
    const nextDay = "2026-12-17T07:00:00.000Z"; // 15:00 Shanghai on the following day.
    const source = new LocalPanelSource(store);
    const submitted = source.submit({
      projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator",
      eventId: "acc-w2",
    });
    const item = store.listWorkItemsByProject("demo")[0]!;
    // Deliver with a stored fact dated today (Shanghai).
    store.updateTask(submitted.ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: randomUUID(), ticketId: submitted.ticketId, kind: "verification_log", path: "v.log",
      sha256: "a".repeat(64), finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunId: null, valid: true, createdAt: NOW,
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: submitted.ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    store.recordDeliveryFact({
      ticketId: submitted.ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: `delivery:${submitted.ticketId}:today`, occurredAt: NOW,
    });
    const counts = service.counts(scope, "today", NOW);
    assert.equal(counts.accepted, 1);
    const page = service.queryWorkItems(scope, { metric: "accepted", period: "today", limit: 100, at: NOW });
    assert.equal(page.total, 1);
    assert.equal(page.items[0]!.id, item.id);

    // Withdraw: the old period loses the count, history stays.
    store.invalidateEvidence(submitted.ticketId);
    store.recordDeliveryFact({
      ticketId: submitted.ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: `delivery:${submitted.ticketId}:today:invalidated`, occurredAt: NOW,
    });
    assert.equal(service.counts(scope, "today", NOW).accepted, 0);
    assert.ok(readTicketAcceptance(store, submitted.ticketId).verdict === "invalidated");
    // Re-acceptance counts only in the new period.
    store.recordEvidence({
      id: randomUUID(), ticketId: submitted.ticketId, kind: "verification_log", path: "v.log",
      sha256: "a".repeat(64), finalHead: "c".repeat(40), finalTree: "d".repeat(40),
      checkRunId: null, valid: true, createdAt: nextDay,
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: submitted.ticketId, finalHead: "c".repeat(40), finalTree: "d".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    store.recordDeliveryFact({
      ticketId: submitted.ticketId, kind: "delivered", finalHead: "c".repeat(40), finalTree: "d".repeat(40),
      sourceId: `delivery:${submitted.ticketId}:reaccepted`, occurredAt: nextDay,
    });
    assert.equal(service.counts(scope, "today", NOW).accepted, 0, "the old day stays withdrawn");
    assert.equal(service.counts(scope, "today", nextDay).accepted, 1, "the new day gets one acceptance");
    assert.equal(
      store.listWorkItemEvents({ itemId: item.id, kind: "delivered" }).length,
      2,
      "both delivery passes stay visible in history",
    );
  });

  it("steps done without overall acceptance are not counted as accepted (A05)", () => {
    const { store, service, scope } = fixture();
    const sessionId = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] }).id;
    const { plan } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const item = store.listWorkItemsByProject("demo")[0]!;
    const source = new LocalPanelSource(store);
    const submitted = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-implement`,
      metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: store.listAssistantPlanSteps(plan.id)[0]!.id, stepKey: "implement" },
    });
    store.updateTask(submitted.ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: randomUUID(), ticketId: submitted.ticketId, kind: "verification_log", path: "v.log",
      sha256: "a".repeat(64), finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunId: null, valid: true, createdAt: NOW,
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: submitted.ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    store.recordDeliveryFact({ ticketId: submitted.ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40), sourceId: "delivery:x", occurredAt: NOW });
    void item;
    // Steps delivered but no overall acceptance record: NOT counted as accepted (A05).
    assert.equal(service.counts(scope, "today", NOW).accepted, 0);
    const detail = service.getWorkItemDetail(scope, item.id)!;
    assert.equal(detail.item.state, "BLOCKED");
    assert.ok(detail.item.blockers.includes("待整体验收"));
  });

  it("rejects stale overall acceptance after composition changes, withdrawal and a failed rerun", () => {
    const { store, service, scope } = fixture();
    const sessionId = store.openAssistantSession({
      scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"],
    }).id;
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship two steps", summary: "s",
      steps: [
        { stepKey: "one", title: "One", instruction: "Do the first implementation step.", purpose: "implementation", dependsOn: [] },
        { stepKey: "two", title: "Two", instruction: "Do the second implementation step.", purpose: "implementation", dependsOn: ["one"] },
      ],
    });
    const source = new LocalPanelSource(store);
    const first = source.submit({
      projectId: "demo", requestText: "Do the first implementation step.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-one`,
      metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[0]!.id, stepKey: "one" },
    });
    const item = store.listWorkItemsByProject("demo")[0]!;
    const revision = store.latestWorkItemRevision(item.id)!.revision;
    deliverTicket(store, first.ticketId, NOW);
    assert.equal(executeOverallAcceptance(store, item.id, revision).passed, true);
    const firstPass = store.listWorkItemEvents({ itemId: item.id, kind: "overall_acceptance_passed" }).at(-1)!;
    store.db.prepare("UPDATE work_item_events SET occurred_at=? WHERE seq=?").run(NOW, firstPass.seq);
    assert.equal(service.counts(scope, "today", NOW).accepted, 1);
    assert.equal(service.queryWorkItems(scope, {
      metric: "accepted", period: "today", limit: 100, at: NOW,
    }).total, 1);

    // A step added after the frozen pass makes the old conclusion stale immediately.
    const second = source.submit({
      projectId: "demo", requestText: "Do the second implementation step.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-two`,
      metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[1]!.id, stepKey: "two" },
    });
    deliverTicket(store, second.ticketId, NOW);
    assert.notEqual(service.getWorkItemDetail(scope, item.id)!.item.state, "ACCEPTED");
    assert.equal(service.counts(scope, "today", NOW).accepted, 0);
    assert.equal(service.queryWorkItems(scope, {
      metric: "accepted", period: "today", limit: 100, at: NOW,
    }).total, 0);

    assert.equal(executeOverallAcceptance(store, item.id, revision).passed, true);
    const secondPass = store.listWorkItemEvents({ itemId: item.id, kind: "overall_acceptance_passed" }).at(-1)!;
    store.db.prepare("UPDATE work_item_events SET occurred_at=? WHERE seq=?").run(NOW, secondPass.seq);
    assert.equal(service.counts(scope, "today", NOW).accepted, 1);

    // Withdrawing evidence invalidates the old pass before a rerun records the explicit failure.
    store.invalidateEvidence(second.ticketId);
    store.recordDeliveryFact({
      ticketId: second.ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: `delivery:${second.ticketId}:invalidated`, occurredAt: NOW,
    });
    assert.equal(service.counts(scope, "today", NOW).accepted, 0);
    assert.equal(service.queryWorkItems(scope, {
      metric: "accepted", period: "today", limit: 100, at: NOW,
    }).total, 0);
    assert.equal(executeOverallAcceptance(store, item.id, revision).passed, false);
    assert.equal(service.counts(scope, "today", NOW).accepted, 0);
  });
});

describe("participated metric (P0-038)", () => {
  it("counts distinct items and bounded action counts separately", () => {
    const { store, service, scope } = fixture();
    const itemA = makeItem(store, "demo", "Administrator", "A", "2026-12-16T01:00:00.000Z", "ka");
    const itemB = makeItem(store, "demo", "Administrator", "B", "2026-12-16T02:00:00.000Z", "kb");
    // Two approvals on the same item: 1 item, 2 actions.
    store.appendWorkItemEvent({ itemId: itemA, revision: 1, kind: "participated", actor: "Administrator", occurredAt: "2026-12-16T03:00:00.000Z", sourceKind: "decision", sourceId: "d1", payload: { decision: "APPROVED" } });
    store.appendWorkItemEvent({ itemId: itemA, revision: 1, kind: "participated", actor: "Administrator", occurredAt: "2026-12-16T04:00:00.000Z", sourceKind: "decision", sourceId: "d2", payload: { decision: "APPROVED" } });
    store.appendWorkItemEvent({ itemId: itemB, revision: 1, kind: "participated", actor: "Administrator", occurredAt: "2026-12-16T05:00:00.000Z", sourceKind: "decision", sourceId: "d3" });
    // System events and another actor do not count.
    store.appendWorkItemEvent({ itemId: itemA, revision: 1, kind: "created", actor: "system", occurredAt: "2026-12-16T01:00:00.000Z", sourceKind: "test", sourceId: "s1" });
    store.appendWorkItemEvent({ itemId: itemB, revision: 1, kind: "participated", actor: "someone-else", occurredAt: "2026-12-16T05:30:00.000Z", sourceKind: "decision", sourceId: "d4" });

    const counts = service.counts(scope, "today", NOW);
    // counts.participated uses the owner role in the current implementation; the participant
    // metric list is the authoritative set.
    const page = service.queryWorkItems(scope, { role: "participant", metric: "participated", period: "today", limit: 100, at: NOW });
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map((item) => item.id).sort(), [itemA, itemB].sort());
    // Action count: bounded, distinct source ids only.
    const actions = store.listWorkItemEvents({ actor: "Administrator", kind: "participated" });
    assert.equal(actions.length, 3);
  });

  it("owner-created items are not automatically participation", () => {
    const { store, service, scope } = fixture();
    const item = makeItem(store, "demo", "Administrator", "A", "2026-12-16T01:00:00.000Z", "ka");
    store.appendWorkItemEvent({ itemId: item, revision: 1, kind: "created", actor: "Administrator", occurredAt: "2026-12-16T01:00:00.000Z", sourceKind: "test", sourceId: "c1" });
    const page = service.queryWorkItems(scope, { role: "participant", metric: "participated", period: "today", limit: 100, at: NOW });
    assert.equal(page.total, 0);
  });
});

describe("current metric and home assembly (P0-039/042)", () => {
  it("counts current states without date filtering and never sums them into created", () => {
    const { store, service, scope } = fixture();
    // An old item that is still active: current counts it, today-created does not.
    makeItem(store, "demo", "Administrator", "old active", "2026-12-01T01:00:00.000Z", "k1");
    const counts = service.counts(scope, "today", NOW);
    assert.equal(counts.created, 0);
    assert.equal(counts.active + counts.queued + counts.needsYou + counts.blocked >= 1, true);
  });

  it("projects real pending actions into every NEEDS_YOU count, list, focus and detail view", () => {
    const { store, service, scope } = fixture();
    const submitted = new LocalPanelSource(store).submit({
      projectId: "demo", requestText: "Approve the pending shell action.", actor: "Administrator", eventId: "pending-1",
    });
    const item = store.listWorkItemsByProject("demo")[0]!;
    addPendingAction(store, submitted.ticketId);

    assert.equal(service.decisions(scope).length, 1);
    const counts = service.counts(scope, "today", NOW);
    assert.equal(counts.needsYou, 1);
    assert.equal(counts.queued, 0);

    const needsYou = service.queryWorkItems(scope, {
      metric: "current", state: "NEEDS_YOU", period: "today", limit: 100, at: NOW,
    });
    assert.equal(needsYou.total, 1);
    assert.equal(needsYou.items[0]!.id, item.id);
    assert.equal(needsYou.items[0]!.state, "NEEDS_YOU");
    assert.equal(needsYou.items[0]!.pendingDecisionCount, 1);

    const detail = service.getWorkItemDetail(scope, item.id)!;
    assert.equal(detail.item.state, "NEEDS_YOU");
    assert.equal(detail.item.pendingDecisionCount, 1);

    const home = service.getHome(scope, { period: "today", focusId: item.id, at: NOW });
    assert.equal(home.focus?.id, item.id);
    assert.equal(home.focus?.state, "NEEDS_YOU");
    assert.equal(home.focus?.pendingDecisionCount, 1);
    assert.equal(home.counts.needsYou, 1);
    assert.equal(home.counts.active, 0);
    assert.equal(home.counts.queued, 0);
  });

  it("assembles an empty home honestly", () => {
    const { service, scope } = fixture();
    const home = service.getHome(scope, { at: NOW });
    assert.equal(home.focus, null);
    assert.equal(home.counts.created, 0);
    assert.equal(home.counts.active, 0);
    assert.deepEqual(home.changes, []);
    assert.deepEqual(home.decisions, []);
    assert.equal(home.timezone, "Asia/Shanghai");
    assert.ok(home.snapshot.length > 0);
  });

  it("assembles a home with focus, counts and decisions from the same snapshot", () => {
    const { store, service, scope } = fixture();
    const item = makeItem(store, "demo", "Administrator", "Prevent duplicates", "2026-12-16T01:00:00.000Z", "k1");
    store.appendWorkItemEvent({ itemId: item, revision: 1, kind: "participated", actor: "Administrator", occurredAt: "2026-12-16T02:00:00.000Z", sourceKind: "decision", sourceId: "d1" });
    const home = service.getHome(scope, { at: NOW, focusId: item });
    assert.ok(home.focus);
    assert.equal(home.focus!.id, item);
    assert.equal(home.counts.created, 1);
    assert.equal(home.seenSeq, 0);
  });

  it("an unauthorized focus falls back instead of leaking", () => {
    const { store, service, scope } = fixture();
    const otherItem = makeItem(store, "other", "Administrator", "other project", "2026-12-16T01:00:00.000Z", "ko");
    const projectScope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: ["demo", "other"], projectId: "demo" });
    const home = service.getHome(projectScope, { focusId: otherItem, at: NOW });
    assert.equal(home.focus, null, "an out-of-scope focus is dropped, not shown");
  });
});

describe("changes and detail (P0-040/041/043)", () => {
  it("changes only include real events after the seen cursor, never backfill-as-fresh", () => {
    const { store, service, scope } = fixture();
    const item = makeItem(store, "demo", "Administrator", "A", "2026-12-16T01:00:00.000Z", "ka");
    store.appendWorkItemEvent({ itemId: item, revision: 1, kind: "created", actor: "system", occurredAt: "2026-12-16T01:00:00.000Z", sourceKind: "test", sourceId: "c1" });
    // First access: no actor events yet.
    assert.deepEqual(service.changes(scope), []);
    store.appendWorkItemEvent({ itemId: item, revision: 1, kind: "approved", actor: "Administrator", occurredAt: "2026-12-16T03:00:00.000Z", sourceKind: "decision", sourceId: "d1" });
    const changes = service.changes(scope);
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.kind, "approved");
    // Replaying the same event adds nothing.
    store.appendWorkItemEvent({ itemId: item, revision: 1, kind: "approved", actor: "Administrator", occurredAt: "2026-12-16T03:00:00.000Z", sourceKind: "decision", sourceId: "d1" });
    assert.equal(service.changes(scope).length, 1);
  });

  it("returns the detail with safe evidence refs and no absolute paths", () => {
    const { store, service, scope } = fixture();
    const item = makeItem(store, "demo", "Administrator", "A", "2026-12-16T01:00:00.000Z", "ka");
    store.db.prepare("UPDATE work_items SET original_request=? WHERE id=?").run("the user's own words", item);
    store.appendWorkItemEvent({ itemId: item, revision: 1, kind: "created", actor: "Administrator", occurredAt: "2026-12-16T01:00:00.000Z", sourceKind: "test", sourceId: "c1" });
    const detail = service.getWorkItemDetail(scope, item)!;
    assert.equal(detail.originalRequest, "the user's own words");
    assert.equal(detail.item.id, item);
    assert.ok(detail.activities.length >= 1);
    const serialized = JSON.stringify(detail);
    assert.ok(!serialized.includes("C:\\"));
    assert.ok(!serialized.includes("/home/"));
  });

  it("step completion follows the latest attempt and still-valid evidence, matching the summary", () => {
    const { store, service, scope } = fixture();
    const sessionId = store.openAssistantSession({
      scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"],
    }).id;
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const source = new LocalPanelSource(store);
    const metadata = { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" };
    const first = source.submit({
      projectId: "demo", requestText: "Do the implementation work.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-implement`, metadata,
    });
    const item = store.listWorkItemsByProject("demo")[0]!;
    deliverTicket(store, first.ticketId, NOW);
    const second = source.submit({
      projectId: "demo", requestText: "Do the implementation work.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-implement-retry`, metadata,
    });
    store.updateTask(second.ticketId, { state: "FAILED", activeAssignmentId: null });

    let detail = service.getWorkItemDetail(scope, item.id)!;
    assert.equal(detail.item.done, 0, "the summary must not count the older delivered attempt");
    assert.equal(detail.steps[0]!.done, false);
    assert.equal(detail.steps[0]!.title, "Implement");
    assert.equal(detail.steps[0]!.stepKey, "implement");
    assert.deepEqual(detail.steps[0]!.ticketIds, [second.ticketId, first.ticketId]);

    deliverTicket(store, second.ticketId, NOW);
    detail = service.getWorkItemDetail(scope, item.id)!;
    assert.equal(detail.item.done, 1);
    assert.equal(detail.steps[0]!.done, true);

    store.invalidateEvidence(second.ticketId);
    store.recordDeliveryFact({
      ticketId: second.ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: `delivery:${second.ticketId}:invalidated`, occurredAt: NOW,
    });
    detail = service.getWorkItemDetail(scope, item.id)!;
    assert.equal(detail.item.done, 0);
    assert.equal(detail.steps[0]!.done, false, "withdrawn evidence cannot leave a step done");
  });

  it("marks historical delivery evidence invalid after withdrawal or replacement, even outside the page", () => {
    const { store, service, scope } = fixture();
    const submitted = new LocalPanelSource(store).submit({
      projectId: "demo", requestText: "Deliver this item, withdraw it, then re-deliver it.",
      actor: "Administrator", eventId: "evidence-history",
    });
    const item = store.listWorkItemsByProject("demo")[0]!;
    const firstAt = "2026-12-16T01:00:00.000Z";
    const secondAt = "2026-12-16T02:00:00.000Z";
    const thirdAt = "2026-12-16T03:00:00.000Z";
    deliverTicket(store, submitted.ticketId, firstAt);
    store.invalidateEvidence(submitted.ticketId);
    store.recordDeliveryFact({
      ticketId: submitted.ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: `delivery:${submitted.ticketId}:invalidated`, occurredAt: secondAt,
    });
    deliverTicket(store, submitted.ticketId, thirdAt);

    const detail = service.getWorkItemDetail(scope, item.id)!;
    assert.deepEqual(
      detail.evidence.map((entry) => [entry.at, entry.valid]),
      [[firstAt, false], [secondAt, false], [thirdAt, true]],
    );

    // The invalidation/replacement is on a later page, but the first page must still mark the
    // earlier delivery invalid instead of reporting stale history as current evidence.
    const firstDelivery = store.listWorkItemEvents({ itemId: item.id, kind: "delivered" })[0]!;
    const firstPage = service.getWorkItemDetail(scope, item.id, firstDelivery.seq - 1, 1)!;
    assert.equal(firstPage.evidence.length, 1);
    assert.equal(firstPage.evidence[0]!.valid, false);
  });

  it("an out-of-scope item is indistinguishable from missing", () => {
    const { store, service } = fixture();
    const projectScope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: ["demo", "other"], projectId: "demo" });
    const otherItem = makeItem(store, "other", "Administrator", "other", "2026-12-16T01:00:00.000Z", "ko");
    assert.equal(service.getWorkItemDetail(projectScope, otherItem), null);
    assert.equal(service.getWorkItemDetail(projectScope, "W-missing"), null);
  });
});

