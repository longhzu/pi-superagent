// P0-067: reproducible W1-W5 isolation fixture. Temporary database, fixed clock
// 2026-12-16 15:00 Asia/Shanghai (= 2026-12-16T07:00:00Z), two test projects (A=demo, B=other).
// Seeded through the real Store API; timestamps are then pinned to the fixed clock. No model,
// no network, no production database. Running twice yields the same counts and states.
//
// Usage: node scripts/assistant-home-fixture.mjs [--json] [--extra=120] [--keep]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const { Store } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/store.js")).href);
const { LocalPanelSource } = await import(pathToFileURL(join(ROOT, "apps/server/dist/source/local-panel-source.js")).href);

// Fixed clock: Shanghai 2026-12-16 15:00.
const DEFAULT_ANCHOR = "2026-12-16T07:00:00.000Z";

/** Compute the fixture timestamps for a Shanghai "today" anchored at anchorMs. */
export function timesFor(anchorMs) {
  const shanghaiMs = anchorMs + 8 * 3600 * 1000;
  const y = new Date(shanghaiMs).getUTCFullYear();
  const m = new Date(shanghaiMs).getUTCMonth(); // 0-based
  const d = new Date(shanghaiMs).getUTCDate();
  const utcOfShanghai = (yy, mm, dd, hh) => Date.UTC(yy, mm, dd, hh - 8); // Shanghai wall clock -> UTC
  const day = (offsetDays) => {
    const base = new Date(Date.UTC(y, m, d));
    base.setUTCDate(base.getUTCDate() + offsetDays);
    return { y: base.getUTCFullYear(), m: base.getUTCMonth(), d: base.getUTCDate() };
  };
  const today = day(0);
  const yesterday = day(-1);
  const iso = (dd, hh, mi) => new Date(utcOfShanghai(dd.y, dd.m, dd.d, hh) + mi * 60000).toISOString();
  return {
    w1Created: iso(today, 9, 0),
    w2Created: iso(yesterday, 14, 0),
    w2Accepted: iso(today, 0, 5),
    w2Noted: iso(today, 11, 0),
    w3Created: iso(today, 10, 0),
    w4Answered: iso(today, 12, 0),
    w4Approved: iso(today, 13, 0),
    w5Accepted: iso(yesterday, 0, 30),
    w5Noted: iso(today, 12, 30),
    todayLabel: `${String(today.y).padStart(4, "0")}-${String(today.m + 1).padStart(2, "0")}-${String(today.d).padStart(2, "0")}`,
  };
}

function pin(store, table, id, column, value) {
  store.db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(value, id);
}

/**
 * Full delivery chain so the live auditDelivered keeps the Ticket DELIVERED: proposal →
 * contract → mandate → assignment → prepared workspace → candidate → check run → evidence →
 * review report → delivery fact. Mirrors the delivery-service test fixture.
 */
export async function deliverTicket(store, workspaces, project, ticketId, baseCommit, occurredAt) {
  const { compileContract } = await import(pathToFileURL(join(ROOT, "apps/server/dist/domain/policy.js")).href);
  const { createMandate, sha256 } = await import(pathToFileURL(join(ROOT, "packages/contracts/dist/index.js")).href);
  const proposal = {
    goal: "Deliver the fixture work", audience: "Operators", includedScope: ["src"], excludedScope: [],
    allowedRoots: ["src"], commandIds: ["check"],
    acceptance: [{ id: "A1", text: "Check passes", required: true }],
    risks: [], ambiguities: [], steps: ["Deliver"],
  };
  store.saveProposal(ticketId, proposal);
  const contract = compileContract({ ticketId, project, proposal, baseCommit });
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticketId, mandate.mandateId);
  const prepared = await workspaces.prepare(mandate, project);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(prepared.workspacePath, "src", "a.txt"), "delivered\n");
  const candidate = await workspaces.createCandidate(mandate, project);
  store.updateAssignment(assignment.id, { workspaceDigest: candidate.workspaceDigest, state: "DELIVERED" });
  store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null, failureReason: null });
  const logPath = join(ROOT, "verification", "reports", "evidence", "assistant-home", `fixture-${ticketId}.log`);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(ROOT, "verification", "reports", "evidence", "assistant-home"), { recursive: true });
  writeFileSync(logPath, "PASS\n");
  const logSha256 = sha256("PASS\n");
  const run = {
    id: randomUUID(), ticketId, assignmentId: assignment.id,
    finalHead: candidate.finalHead, finalTree: candidate.finalTree, commandId: "check",
    status: "PASS", exitCode: 0, logPath, logSha256,
    startedAt: occurredAt, endedAt: occurredAt,
  };
  store.recordCheckRun(run);
  store.recordEvidence({
    id: randomUUID(), ticketId, kind: "verification_log", path: logPath, sha256: logSha256,
    finalHead: candidate.finalHead, finalTree: candidate.finalTree, checkRunId: run.id, valid: true, createdAt: occurredAt,
  });
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId, finalHead: candidate.finalHead, finalTree: candidate.finalTree,
    checkRunIds: [run.id], overall: "PASS",
    acceptance: contract.acceptance.map((item) => ({ id: item.id, status: "PASS", reason: "ok" })),
    issues: [],
  });
  store.recordDeliveryFact({
    ticketId, kind: "delivered", finalHead: candidate.finalHead, finalTree: candidate.finalTree,
    sourceId: `fixture-delivered-${ticketId}`, occurredAt,
  });
  return { finalHead: candidate.finalHead, finalTree: candidate.finalTree };
}

export async function seed(store, source, extra, anchorMs, delivery) {
  const T = timesFor(anchorMs ?? Date.parse(DEFAULT_ANCHOR));
  const summary = {};
  const sessionId = store.openAssistantSession({
    scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"],
  }).id;

  // ---- W1 · A: four-step plan, steps 1-2 delivered (two retries), step 3 verifying, step 4 undispatched.
  const w1 = store.createAssistantPlan({
    sessionId, projectId: "demo", actor: "Administrator",
    title: "防止重复下单", summary: "四步计划",
    steps: [
      { stepKey: "s1", title: "第一步", instruction: "Do step one of the work.", purpose: "implementation", dependsOn: [] },
      { stepKey: "s2", title: "第二步", instruction: "Do step two of the work.", purpose: "implementation", dependsOn: ["s1"] },
      { stepKey: "s3", title: "第三步", instruction: "Verify step three of the work.", purpose: "verification", dependsOn: ["s2"] },
      { stepKey: "s4", title: "第四步", instruction: "Do step four of the work.", purpose: "verification", dependsOn: ["s3"] },
    ],
  });
  const w1Item = store.listWorkItemsByProject("demo").find((i) => i.title === "防止重复下单");
  const w1Steps = store.listAssistantPlanSteps(w1.plan.id);
  const w1Tickets = {};
  w1Steps.forEach((step, index) => {
    const ids = [];
    const attempts = index < 2 ? 2 : 1; // steps 1-2 include retries
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const submitted = source.submit({
        projectId: "demo", requestText: step.instruction, actor: "Administrator",
        eventId: `fixture-w1-${step.stepKey}-a${attempt}`,
        metadata: { createdBy: "assistant", sessionId, planId: w1.plan.id, stepId: step.id, stepKey: step.stepKey },
      });
      ids.push(submitted.ticketId);
    }
    w1Tickets[step.stepKey] = ids;
    store.updateAssistantPlanStep(step.id, { ticketId: ids[0] });
  });
  // Steps 1-2 delivered with valid evidence on the latest attempt.
  for (const stepKey of ["s1", "s2"]) {
    const ticketId = w1Tickets[stepKey][w1Tickets[stepKey].length - 1];
    if (delivery) {
      await deliverTicket(store, delivery.workspaces, delivery.projectById.demo, ticketId, delivery.baseCommitById.demo, T.w1Created);
    } else {
      store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
      store.recordEvidence({
        id: randomUUID(), ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
        finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true, createdAt: T.w1Created,
      });
      store.saveReviewReport({
        schemaVersion: "0.1", ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
        checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
      });
      store.recordDeliveryFact({ ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40), sourceId: `fixture-w1-${stepKey}`, occurredAt: T.w1Created });
    }
  }
  // Step 3 verifying; step 4 queued.
  store.updateTask(w1Tickets.s3[0], { state: "VERIFYING" });
  store.updateTask(w1Tickets.s4[0], { state: "QUEUED" });
  pin(store, "work_items", w1Item.id, "created_at", T.w1Created);
  summary.w1 = { itemId: w1Item.id, planId: w1.plan.id, steps: 4, done: 2, state: "ACTIVE" };

  // ---- W2 · A: created yesterday from the task page, accepted today 00:05, noted today 11:00.
  const w2Source = source.submit({
    projectId: "demo", requestText: "昨天从任务页新建的独立工单", actor: "Administrator",
    eventId: "fixture-w2",
  });
  const w2Item = store.listWorkItemsByProject("demo").find((i) => i.originKey === "fixture-w2");
  if (delivery) {
    await deliverTicket(store, delivery.workspaces, delivery.projectById.demo, w2Source.ticketId, delivery.baseCommitById.demo, T.w2Accepted);
  } else {
    store.updateTask(w2Source.ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: randomUUID(), ticketId: w2Source.ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
      finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true, createdAt: T.w2Accepted,
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: w2Source.ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    store.recordDeliveryFact({ ticketId: w2Source.ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40), sourceId: "fixture-w2-delivered", occurredAt: T.w2Accepted });
  }
  pin(store, "work_items", w2Item.id, "created_at", T.w2Created);
  pin(store, "tasks", w2Source.ticketId, "created_at", T.w2Created);
  pin(store, "tasks", w2Source.ticketId, "updated_at", T.w2Noted);
  summary.w2 = { itemId: w2Item.id, ticketId: w2Source.ticketId };

  // ---- W3 · B: created today 10:00 via the assistant, waiting for my clarification.
  const w3Source = source.submit({
    projectId: "other", requestText: "月报是否包含退款订单", actor: "Administrator",
    eventId: "fixture-w3",
  });
  store.updateTask(w3Source.ticketId, { state: "NEEDS_CLARIFICATION" });
  const w3Item = store.listWorkItemsByProject("other")[0];
  pin(store, "work_items", w3Item.id, "created_at", T.w3Created);
  pin(store, "tasks", w3Source.ticketId, "created_at", T.w3Created);
  summary.w3 = { itemId: w3Item.id, ticketId: w3Source.ticketId };

  // ---- W4 · A: initiated by someone else; I answered and approved once each today, unfinished.
  const w4Source = source.submit({
    projectId: "demo", requestText: "别人发起的需要我参与的工单", actor: "someone-else",
    eventId: "fixture-w4",
  });
  const w4Item = store.listWorkItemsByProject("demo").find((i) => i.originKey === "fixture-w4");
  store.updateTask(w4Source.ticketId, { state: "RUNNING" });
  store.appendWorkItemEvent({ itemId: w4Item.id, revision: 1, kind: "participated", actor: "Administrator", occurredAt: T.w4Answered, sourceKind: "decision", sourceId: "fixture-w4-answer", payload: { kind: "clarification" } });
  store.appendWorkItemEvent({ itemId: w4Item.id, revision: 1, kind: "participated", actor: "Administrator", occurredAt: T.w4Approved, sourceKind: "decision", sourceId: "fixture-w4-approve", payload: { kind: "approval" } });
  pin(store, "work_items", w4Item.id, "created_at", T.w2Created);
  summary.w4 = { itemId: w4Item.id, ticketId: w4Source.ticketId, actions: 2 };

  // ---- W5 · A: accepted yesterday, only the description updated today.
  const w5Source = source.submit({
    projectId: "demo", requestText: "昨天验收今天改说明的工单", actor: "Administrator",
    eventId: "fixture-w5",
  });
  const w5Item = store.listWorkItemsByProject("demo").find((i) => i.originKey === "fixture-w5");
  if (delivery) {
    await deliverTicket(store, delivery.workspaces, delivery.projectById.demo, w5Source.ticketId, delivery.baseCommitById.demo, T.w5Accepted);
  } else {
    store.updateTask(w5Source.ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: randomUUID(), ticketId: w5Source.ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
      finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true, createdAt: T.w5Accepted,
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: w5Source.ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    store.recordDeliveryFact({ ticketId: w5Source.ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40), sourceId: "fixture-w5-delivered", occurredAt: T.w5Accepted });
  }
  pin(store, "work_items", w5Item.id, "created_at", T.w2Created);
  pin(store, "tasks", w5Source.ticketId, "created_at", T.w2Created);
  pin(store, "tasks", w5Source.ticketId, "updated_at", T.w5Noted);
  summary.w5 = { itemId: w5Item.id, ticketId: w5Source.ticketId };

  // ---- Extra items for pagination (A02): distinct titles, all owned by me, created today.
  for (let index = 0; index < extra; index += 1) {
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: `extra-${index}`,
      title: `分页测试目标 ${String(index).padStart(3, "0")}`, goal: "g", acceptance: [], ownerActor: "Administrator",
    });
  }
  summary.extra = extra;
  return summary;
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const keep = args.includes("--keep");
  const extraArg = args.find((a) => a.startsWith("--extra="));
  const extra = extraArg ? Number(extraArg.slice("--extra=".length)) : 0;
  const directory = mkdtempSync(join(tmpdir(), "pi-assistant-fixture-"));
  const store = new Store(join(directory, "control.db"));
  const source = new LocalPanelSource(store);
  const summary = await seed(store, source, extra);

  // Verify determinism: re-seed into a second database and compare counts.
  const directory2 = mkdtempSync(join(tmpdir(), "pi-assistant-fixture-2-"));
  const store2 = new Store(join(directory2, "control.db"));
  const source2 = new LocalPanelSource(store2);
  await seed(store2, source2, extra);
  const count = (s) => ({
    items: Number(s.db.prepare("SELECT COUNT(*) AS c FROM work_items").get().c),
    tickets: Number(s.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get().c),
    events: Number(s.db.prepare("SELECT COUNT(*) AS c FROM work_item_events").get().c),
  });
  const c1 = count(store);
  const c2 = count(store2);
  const deterministic = JSON.stringify(c1) === JSON.stringify(c2);

  // P0-067: verify the W1-W5 initial counts through the real query service.
  const { WorkItemQueryService } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/work-item-query.js")).href);
  const { resolveWorkItemScope } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/work-item-scope.js")).href);
  const query = new WorkItemQueryService(store);
  const globalScope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: ["demo", "other"] });
  const projectAScope = resolveWorkItemScope({ actor: "Administrator", store, registeredProjectIds: ["demo", "other"], projectId: "demo" });
  const globalCounts = query.counts(globalScope, "today", Date.parse(DEFAULT_ANCHOR));
  const projectACounts = query.counts(projectAScope, "today", Date.parse(DEFAULT_ANCHOR));
  const expected = {
    global: { created: 2, accepted: 1, active: 1, needsYou: 1 },
    projectA: { created: 1, accepted: 1, needsYou: 0 },
  };
  const countsMatch =
    globalCounts.created === expected.global.created &&
    globalCounts.accepted === expected.global.accepted &&
    globalCounts.active === expected.global.active &&
    globalCounts.needsYou === expected.global.needsYou &&
    projectACounts.created === expected.projectA.created &&
    projectACounts.accepted === expected.projectA.accepted &&
    projectACounts.needsYou === expected.projectA.needsYou;
  // W4 participation is counted separately: 1 item, 2 actions.
  const w4Participation = store.listWorkItemEvents({ actor: "Administrator", kind: "participated" }).length;
  const participationMatch = w4Participation === 2;

  const result = {
    ok: deterministic && countsMatch && participationMatch,
    database: directory,
    database2: directory2,
    now: DEFAULT_ANCHOR,
    counts: c1,
    deterministic,
    countsMatch,
    globalCounts,
    projectACounts,
    w4Participation,
    participationMatch,
    summary,
  };
  store.close();
  store2.close();
  if (!keep) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(directory2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  if (asJson) console.log(JSON.stringify(result, null, 2));
  else console.log(`fixture ${deterministic ? "OK" : "MISMATCH"}: ${JSON.stringify(c1)}`);
  process.exitCode = deterministic ? 0 : 1;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
