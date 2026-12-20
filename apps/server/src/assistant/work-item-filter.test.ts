import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { compileFilterPlan, decodeCursor, encodeCursor } from "./work-item-filter.js";
import { continuationClause } from "./work-item-cursor.js";
import { executeOverallAcceptance } from "./overall-acceptance.js";
import type { SQLInputValue } from "node:sqlite";

// P0-034: counts and lists consume the same compiled plan and can never disagree.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-filter-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return { store, directory };
}

/** Run one plan as a count and as a full paged collection; both must agree. */
function runPlan(store: Store, plan: ReturnType<typeof compileFilterPlan>): { count: number; ids: string[] } {
  const countRow = store.db.prepare(`SELECT COUNT(DISTINCT wi.id) AS c FROM work_items wi${plan.joins} WHERE ${plan.where}`).get(...(plan.params as SQLInputValue[])) as { c: number };
  const ids: string[] = [];
  let position: { lastCreatedAt: string; lastId: string } | null = null;
  for (;;) {
    const clauses = [plan.where];
    const params = [...plan.params];
    if (position) {
      const cont = continuationClause(position);
      clauses.push(cont.clause);
      params.push(...cont.params);
    }
    const rows = store.db.prepare(
      `SELECT wi.id, wi.created_at FROM work_items wi${plan.joins} WHERE ${clauses.join(" AND ")} ORDER BY ${plan.orderBy} LIMIT 10`,
    ).all(...(params as SQLInputValue[])) as unknown as Array<{ id: string; created_at: string }>;
    for (const row of rows) ids.push(row.id);
    if (rows.length < 10) break;
    position = { lastCreatedAt: rows[rows.length - 1]!.created_at, lastId: rows[rows.length - 1]!.id };
  }
  return { count: Number(countRow.c), ids };
}

describe("compiled filter plan (P0-034)", () => {
  it("count equals the paged collection for every metric/role/period", () => {
    const { store } = fixture();
    const base = Date.parse("2026-12-16T04:00:00.000Z"); // 12:00 Shanghai on 2026-12-16 (Wed)
    // 120 items owned by the actor across two projects, plus noise.
    for (let index = 0; index < 120; index += 1) {
      const createdAt = new Date(base - index * 60_000).toISOString();
      store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at)
        VALUES (?, ?, 'Administrator', 'manual', ?, ?, ?)`).run(`W-${index}`, index % 2 === 0 ? "demo" : "other", `k${index}`, `item ${index}`, createdAt);
    }
    // A participation event on some items.
    for (let index = 0; index < 30; index += 1) {
      store.db.prepare(`INSERT INTO work_item_events(item_id, revision, actor, kind, occurred_at, source_kind, source_id)
        VALUES (?, 1, 'Administrator', 'participated', ?, 'decision', ?)`).run(`W-${index}`, new Date(base - index * 60_000).toISOString(), `p${index}`);
    }
    for (const metric of ["created", "accepted", "participated", "current"] as const) {
      for (const role of ["owner", "participant", "project"] as const) {
        for (const period of ["today", "week", "lastWeek", "month", "custom"] as const) {
          const plan = compileFilterPlan({
            actor: "Administrator", visibleProjectIds: ["demo", "other"], role, metric, period,
            ...(period === "custom" ? { from: "2026-12-01", to: "2026-12-31" } : {}),
            at: base,
          });
          const result = runPlan(store, plan);
          assert.equal(result.count, result.ids.length, `${metric}/${role}/${period}: count ${result.count} != ids ${result.ids.length}`);
          assert.equal(new Set(result.ids).size, result.ids.length, `${metric}/${role}/${period}: duplicate ids`);
        }
      }
    }
  });

  it("q is a literal substring and never widens the boundary", () => {
    const { store } = fixture();
    const base = Date.parse("2026-12-16T04:00:00.000Z");
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at) VALUES ('W-1','demo','Administrator','manual','k1','50% of orders',?)`).run(new Date(base).toISOString());
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at) VALUES ('W-2','demo','someone','manual','k2','50% of orders',?)`).run(new Date(base).toISOString());
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at) VALUES ('W-3','demo','Administrator','manual','k3','other thing',?)`).run(new Date(base).toISOString());
    const plan = compileFilterPlan({
      actor: "Administrator", visibleProjectIds: ["demo"], role: "owner", metric: "current", period: "today", q: "50%", at: base,
    });
    const result = runPlan(store, plan);
    assert.deepEqual(result.ids, ["W-1"], "the % in q stays literal and owner scope holds");
  });

  it("an empty visible-project set matches nothing", () => {
    const { store } = fixture();
    const plan = compileFilterPlan({
      actor: "Administrator", visibleProjectIds: [], role: "owner", metric: "created", period: "today",
    });
    assert.equal(runPlan(store, plan).count, 0);
  });

  it("custom date boundaries are inclusive of both ends", () => {
    const { store } = fixture();
    const base = Date.parse("2026-12-16T04:00:00.000Z");
    // 2026-12-14 00:00 Shanghai = 2026-12-13T16:00Z; 2026-12-16 end = 2026-12-16T16:00Z.
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at) VALUES ('W-a','demo','Administrator','manual','ka','a',?)`).run("2026-12-13T16:00:00.000Z");
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at) VALUES ('W-b','demo','Administrator','manual','kb','b',?)`).run("2026-12-14T16:00:00.000Z");
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at) VALUES ('W-c','demo','Administrator','manual','kc','c',?)`).run("2026-12-16T16:00:00.000Z");
    const plan = compileFilterPlan({
      actor: "Administrator", visibleProjectIds: ["demo"], role: "owner", metric: "created",
      period: "custom", from: "2026-12-14", to: "2026-12-15", at: base,
    });
    assert.deepEqual(runPlan(store, plan).ids.sort(), ["W-a", "W-b"]);
  });

  it("cursor round-trips and rejects malformed input", () => {
    const cursor = encodeCursor({ lastCreatedAt: "2026-12-16T04:00:00.000Z", lastId: "W-9" });
    assert.deepEqual(decodeCursor(cursor), { lastCreatedAt: "2026-12-16T04:00:00.000Z", lastId: "W-9" });
    assert.equal(decodeCursor("not-base64-json"), null);
    assert.equal(decodeCursor(Buffer.from('[1,2,3]', "utf8").toString("base64url")), null);
  });

  it("accepted plan filter requires the current frozen overall-acceptance pass", () => {
    const { store } = fixture();
    const now = "2026-12-16T07:00:00.000Z";
    const sessionId = store.openAssistantSession({
      scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"],
    }).id;
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const source = new LocalPanelSource(store);
    const submit = (eventId: string) => source.submit({
      projectId: "demo", requestText: "Do the implementation work.", actor: "Administrator", eventId,
      metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" },
    });
    const deliver = (ticketId: string) => {
      store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
      store.recordEvidence({
        id: randomUUID(), ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
        finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true, createdAt: now,
      });
      store.saveReviewReport({
        schemaVersion: "0.1", ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
        checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
      });
      store.recordDeliveryFact({
        ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
        sourceId: `delivery:${ticketId}:${randomUUID()}`, occurredAt: now,
      });
    };
    const acceptedIds = () => runPlan(store, compileFilterPlan({
      actor: "Administrator", visibleProjectIds: ["demo"], role: "owner", metric: "accepted",
      period: "today", at: Date.parse(now),
    })).ids;

    const first = submit(`assistant-plan-${plan.id}-one`);
    const item = store.listWorkItemsByProject("demo")[0]!;
    const revision = store.latestWorkItemRevision(item.id)!.revision;
    deliver(first.ticketId);
    assert.equal(executeOverallAcceptance(store, item.id, revision).passed, true);
    const firstPass = store.listWorkItemEvents({ itemId: item.id, kind: "overall_acceptance_passed" }).at(-1)!;
    store.db.prepare("UPDATE work_item_events SET occurred_at=? WHERE seq=?").run(now, firstPass.seq);
    assert.deepEqual(acceptedIds(), [item.id]);

    // A new attempt changes the live composition; the old frozen pass no longer counts.
    const retry = submit(`assistant-plan-${plan.id}-retry`);
    deliver(retry.ticketId);
    assert.deepEqual(acceptedIds(), []);
    assert.equal(executeOverallAcceptance(store, item.id, revision).passed, true);
    const latestPass = store.listWorkItemEvents({ itemId: item.id, kind: "overall_acceptance_passed" }).at(-1)!;
    store.db.prepare("UPDATE work_item_events SET occurred_at=? WHERE seq=?").run(now, latestPass.seq);
    assert.deepEqual(acceptedIds(), [item.id]);

    // A later withdrawal invalidates the pass immediately and remains excluded after failure.
    store.invalidateEvidence(retry.ticketId);
    store.recordDeliveryFact({
      ticketId: retry.ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: `delivery:${retry.ticketId}:invalidated`, occurredAt: now,
    });
    assert.deepEqual(acceptedIds(), []);
    assert.equal(executeOverallAcceptance(store, item.id, revision).passed, false);
    assert.deepEqual(acceptedIds(), []);
  });
});
