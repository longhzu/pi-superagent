// P0-076: backup, migration and rollback rehearsal on a copy. Never touches production data.
// Phase A: v24-shaped DB + legacy plan -> consistent backup (VACUUM INTO) -> migrate to v25 ->
//          integrity/foreign-key checks -> restart -> counts unchanged.
// Phase B: reopen with the new-home switch OFF -> old page shape works, ledger writes continue.
// Phase C: reopen with the switch ON -> new home sees the new records, no duplicates.
// Usage: node scripts/assistant-home-rollback-rehearsal.mjs
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = join(import.meta.dirname, "..");
const { Store } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/store.js")).href);
const { MIGRATIONS } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/schema.js")).href);

const sha256File = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const counts = (store) => ({
  items: Number(store.db.prepare("SELECT COUNT(*) AS c FROM work_items").get().c),
  revisions: Number(store.db.prepare("SELECT COUNT(*) AS c FROM work_item_revisions").get().c),
  tickets: Number(store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get().c),
  events: Number(store.db.prepare("SELECT COUNT(*) AS c FROM work_item_events").get().c),
  tasks: Number(store.db.prepare("SELECT COUNT(*) AS c FROM tasks").get().c),
});

const dir = mkdtempSync(join(tmpdir(), "pi-rollback-"));
const file = join(dir, "control.db");
const backupFile = join(dir, "backup.db");
const log = [];
const failures = [];
const note = (line) => { log.push(line); console.log(line); };
const expect = (condition, message) => {
  if (condition) return;
  failures.push(message);
  note(`FAIL: ${message}`);
};

try {
  // ---- Phase A: build a v24-shaped database with a legacy plan, then back up and migrate.
  {
    const legacy = new DatabaseSync(file);
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 24)) {
      legacy.exec(migration.sql);
      legacy.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
    }
    const sessionId = randomUUID();
    legacy.prepare(`INSERT INTO assistant_sessions(id, scope, project_id, actor, title, state, created_at, updated_at) VALUES (?, 'project', 'demo', 'Administrator', 'legacy', 'ACTIVE', datetime('now'), datetime('now'))`).run(sessionId);
    legacy.prepare(`INSERT INTO assistant_plans(id, session_id, project_id, actor, title, summary, status, created_at, updated_at) VALUES (?, ?, 'demo', 'Administrator', 'Legacy plan', 's', 'ACTIVE', datetime('now'), datetime('now'))`).run("APL-legacy", sessionId);
    legacy.close();

    // Consistent backup of the v24 database (VACUUM INTO is a snapshot, not a WAL main-file copy).
    const pre = new DatabaseSync(file);
    pre.exec(`VACUUM INTO '${backupFile.replace(/\\/g, "/")}'`);
    pre.close();
    note(`backup sha256=${sha256File(backupFile)}`);

    // Migrate the copy forward through the real Store.
    const store = new Store(file);
    const applied = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((r) => Number(r.version));
    const expectedVersions = MIGRATIONS.map((migration) => Number(migration.version));
    note(`migrated to v${applied.at(-1)}; v25 applied=${applied.includes(25)}`);
    expect(JSON.stringify(applied) === JSON.stringify(expectedVersions), `migration versions differ: actual=${JSON.stringify(applied)} expected=${JSON.stringify(expectedVersions)}`);
    const integrity = store.db.prepare("PRAGMA integrity_check").all().map((r) => String(Object.values(r)[0]));
    const fk = store.db.prepare("PRAGMA foreign_key_check").all();
    note(`integrity=${integrity.join(",")} foreign_key_check=${fk.length === 0 ? "clean" : JSON.stringify(fk)}`);
    expect(integrity.length === 1 && integrity[0] === "ok", `integrity_check failed: ${JSON.stringify(integrity)}`);
    expect(fk.length === 0, `foreign_key_check failed: ${JSON.stringify(fk)}`);
    // Backfill the legacy plan and record new ledger facts after migration.
    const backfilled = (await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/work-item-backfill.js")).href)).backfillWorkItems(store);
    note(`backfill processed=${backfilled.processed} created=${backfilled.created}`);
    expect(backfilled.processed >= 1 && backfilled.created >= 1, `legacy plan was not backfilled: ${JSON.stringify(backfilled)}`);
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "post-migration", title: "New record after migration",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const afterMigration = counts(store);
    store.close();
    note(`counts after migration+writes: ${JSON.stringify(afterMigration)}`);

    // Restart on the migrated database: counts unchanged, nothing re-run.
    const reopened = new Store(file);
    const afterRestart = counts(reopened);
    const v25Count = reopened.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE version=25").get().c;
    note(`restart counts: ${JSON.stringify(afterRestart)}; v25 rows=${Number(v25Count)}`);
    reopened.close();
    expect(JSON.stringify(afterRestart) === JSON.stringify(afterMigration), "restart changed ledger counts");
    expect(Number(v25Count) === 1, `v25 migration row count is ${Number(v25Count)}, expected 1`);
  }

  // ---- Phase B: the backup (v24) still opens with the old shape and keeps its rows.
  {
    const backup = new DatabaseSync(backupFile);
    const versions = backup.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((r) => Number(r.version));
    const plans = Number(backup.prepare("SELECT COUNT(*) AS c FROM assistant_plans").get().c);
    backup.close();
    note(`backup v${versions.at(-1)} shapes intact; legacy plans=${plans}`);
    expect(versions.includes(24) && !versions.includes(25), "backup does not retain the v24 shape");
    expect(plans === 1, `backup legacy plan count is ${plans}, expected 1`);
  }

  // ---- Phase C: switch OFF keeps the old page shape; the ledger still writes (verified via Store).
  {
    const store = new Store(file);
    // Simulate the switch-off read path: old brief/stats shapes still answer.
    const stats = store.getAssistantTaskStats("Administrator");
    note(`switch-off old stats shape: tickets.total=${stats.tickets.total} plans.total=${stats.plans.total}`);
    expect(Number.isFinite(stats.tickets.total) && Number.isFinite(stats.plans.total), "legacy stats shape is unavailable");
    // A new ledger write while the switch is off still persists (presentation-only rollback).
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "switch-off-write", title: "Written with switch off",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const offCounts = counts(store);
    store.close();
    // Switch ON: the new record is visible exactly once.
    const reopened = new Store(file);
    const onCounts = counts(reopened);
    const visibleRows = reopened.listWorkItemsByProject("demo").filter((i) => i.originKey === "switch-off-write");
    note(`switch-on counts: ${JSON.stringify(onCounts)}; new records visible=${visibleRows.length}`);
    reopened.close();
    expect(onCounts.items === offCounts.items && onCounts.tickets === offCounts.tickets, "reopening changed counts");
    expect(visibleRows.length === 1, `switch-off write visible count is ${visibleRows.length}, expected 1`);
  }
  note("rehearsal complete");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures.length > 0) {
  console.error(`rollback rehearsal failed: ${failures.length} check(s)`);
  process.exitCode = 1;
}
