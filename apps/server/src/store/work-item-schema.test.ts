import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";
import { MIGRATIONS } from "./schema.js";

// P0-012: migration v25 adds the work-item ledger without touching v1-v24.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

const NEW_TABLES = ["work_items", "work_item_revisions", "work_item_tickets", "work_item_events", "work_item_reads"];

function freshStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), "superagent-v25-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return store;
}

describe("work-item ledger migration (v25)", () => {
  it("is the next version after v24 and applies on a fresh database", () => {
    const versions = MIGRATIONS.map((m) => m.version);
    assert.equal(versions.filter((v) => v === 25).length, 1, "exactly one v25 entry");
    assert.equal(versions.at(-1), 38, "v38 (persisted uncommitted review candidate) must be the last migration");
    const store = freshStore();
    const applied = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>;
    assert.deepEqual(applied.map((r) => r.version), versions);
    for (const table of NEW_TABLES) {
      assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `${table} must exist`);
    }
    const reviewColumns = store.db.prepare("PRAGMA table_info(review_sessions)").all() as Array<{ name: string }>;
    for (const column of ["head_commit", "base_tree", "workspace_fingerprint", "files_json"]) {
      assert.ok(reviewColumns.some((entry) => entry.name === column), `review_sessions.${column} must exist`);
    }
    assert.deepEqual(store.db.prepare("PRAGMA integrity_check").all().map((r) => String(Object.values(r as object)[0])), ["ok"]);
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
  });

  it("upgrades a v24-shaped database forward-only without touching existing rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-v24-upgrade-"));
    const file = join(directory, "control.db");
    let legacy: DatabaseSync | undefined;
    let planId = "";
    let ticketId = "";
    try {
      legacy = new DatabaseSync(file);
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (const migration of MIGRATIONS.filter((entry) => entry.version <= 24)) {
        legacy.exec(migration.sql);
        legacy.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
      }
      // Seed real-shaped v24 rows: a session, a plan and a ticket.
      const sessionId = randomUUID();
      legacy.prepare("INSERT INTO assistant_sessions(id, scope, project_id, actor, title, state, created_at, updated_at) VALUES (?, 'global', NULL, 'Administrator', 'seed', 'ACTIVE', datetime('now'), datetime('now'))")
        .run(sessionId);
      const planIdRow = randomUUID();
      planId = planIdRow;
      legacy.prepare("INSERT INTO assistant_plans(id, session_id, project_id, actor, title, summary, status, created_at, updated_at) VALUES (?, ?, 'demo', 'Administrator', 'Ship it', 'plan', 'ACTIVE', datetime('now'), datetime('now'))")
        .run(planIdRow, sessionId);
      const sourceEventId = randomUUID();
      ticketId = randomUUID();
      legacy.prepare("INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES (?, 'demo', '{}', datetime('now'), ?)")
        .run(sourceEventId, ticketId);
      legacy.prepare("INSERT INTO tasks(id, source_event_id, project_id, request_text, state, created_at, updated_at) VALUES (?, ?, 'demo', 'seed', 'QUEUED', datetime('now'), datetime('now'))")
        .run(ticketId, sourceEventId);
      legacy.close();
    } catch (error) {
      legacy?.close();
      throw error;
    }
    const store = new Store(file);
    stores.push(store);
    assert.ok(store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=25").get());
    for (const table of NEW_TABLES) {
      assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `${table} must exist`);
    }
    // Existing rows unchanged, new tables empty.
    assert.ok(store.db.prepare("SELECT 1 FROM assistant_plans WHERE id=?").get(planId));
    assert.ok(store.db.prepare("SELECT 1 FROM tasks WHERE id=?").get(ticketId));
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM work_items").get() as { c: number }).c, 0);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM work_item_events").get() as { c: number }).c, 0);
    assert.deepEqual(store.db.prepare("PRAGMA integrity_check").all().map((r) => String(Object.values(r as object)[0])), ["ok"]);
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
  });

  it("does not re-run on restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-v25-restart-"));
    const file = join(directory, "control.db");
    const first = new Store(file);
    first.db.prepare("INSERT INTO work_items(id, project_id, origin_kind, origin_key, title, created_at) VALUES ('W-1','demo','manual','k1','t',datetime('now'))").run();
    first.close();
    const second = new Store(file);
    stores.push(second);
    const applied = second.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>;
    assert.equal(applied.filter((r) => r.version === 25).length, 1, "v25 applied exactly once");
    assert.equal((second.db.prepare("SELECT COUNT(*) AS c FROM work_items").get() as { c: number }).c, 1, "rows survive restart");
  });

  it("enforces the ledger constraints", () => {
    const store = freshStore();
    const now = new Date().toISOString();
    const insert = `INSERT INTO work_items(id, project_id, origin_kind, origin_key, title, created_at) VALUES (?, ?, ?, ?, ?, ?)`;
    store.db.prepare(insert).run("W-1", "demo", "manual", "k1", "t", now);
    // Same (project, origin_kind, origin_key) is rejected.
    assert.throws(() => store.db.prepare(insert).run("W-2", "demo", "manual", "k1", "t", now), /UNIQUE|constraint/i);
    // A different project may reuse the key.
    store.db.prepare(insert).run("W-3", "other", "manual", "k1", "t", now);
    // Events dedupe by (source_kind, source_id, kind).
    const event = `INSERT INTO work_item_events(item_id, revision, kind, occurred_at, source_kind, source_id) VALUES ('W-1', 1, 'created', ?, 'test', 'e1')`;
    store.db.prepare(event).run(now);
    assert.throws(() => store.db.prepare(event).run(now), /UNIQUE|constraint/i);
    // Tickets reference real tasks.
    store.db.prepare("INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES ('S-1', 'demo', '{}', ?, 'T-1')").run(now);
    store.db.prepare("INSERT INTO tasks(id, source_event_id, project_id, request_text, state, created_at, updated_at) VALUES ('T-1', 'S-1', 'demo', 'seed', 'QUEUED', ?, ?)").run(now, now);
    store.db.prepare("INSERT INTO work_item_tickets(ticket_id, item_id, revision, step_id, role, attempt, created_at) VALUES ('T-1','W-1',1,NULL,'standalone',1,?)").run(now);
    assert.throws(() => store.db.prepare("INSERT INTO work_item_tickets(ticket_id, item_id, revision, step_id, role, attempt, created_at) VALUES ('T-missing','W-1',1,NULL,'step',1,?)").run(now), /FOREIGN KEY|constraint/i);
    // Read cursors are keyed by (actor, scope_key) and never go backwards below zero.
    store.db.prepare("INSERT INTO work_item_reads(actor, scope_key, last_seen_seq) VALUES ('Administrator','global',5)").run();
    assert.throws(() => store.db.prepare("INSERT INTO work_item_reads(actor, scope_key, last_seen_seq) VALUES ('Administrator','global',9)").run(), /UNIQUE|constraint/i);
  });
});
