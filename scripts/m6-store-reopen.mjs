// Child-process probe: reopens an existing control database in a fresh process and prints what survived.
//
// Restart evidence is only worth anything if the reader was not the writer. This runs as a separate process
// with its own handle to the file, so a state that merely lingered in memory cannot be reported as recovered.
import { DatabaseSync } from "node:sqlite";
import process from "node:process";

const database = process.argv[2];
if (typeof database !== "string" || database === "") {
  console.error("usage: m6-store-reopen.mjs <database-path>");
  process.exit(2);
}
const db = new DatabaseSync(database, { readOnly: true });
try {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map((row) => String(row.name));
  const versions = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => Number(row.version));
  const counts = {};
  for (const table of tables) counts[table] = Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() ?? { n: 0 }).n);
  const journalMode = String((db.prepare("PRAGMA journal_mode").get() ?? {}).journal_mode ?? "");
  const integrity = String((db.prepare("PRAGMA integrity_check").get() ?? {}).integrity_check ?? "");
  // Rows, not just counts: a restart claim that only says "the table still exists" proves nothing about the
  // state inside it, and terminal-not-resurrected is the property S63 actually cares about.
  const column = (table, candidates) => {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name)));
    return candidates.find((name) => cols.has(name)) ?? null;
  };
  const tickets = tables.includes("tasks")
    ? db.prepare("SELECT id, state FROM tasks ORDER BY id").all().map((row) => ({ id: String(row.id), state: String(row.state) }))
    : [];
  const outbox = tables.includes("outbox_messages")
    ? db.prepare("SELECT id, state, attempts FROM outbox_messages ORDER BY id").all().map((row) => ({
        id: String(row.id),
        state: String(row.state),
        // A message that has left the outbox once has settled; attempts counting dispatch is the honest proxy.
        settledCount: ["DISPATCHED", "SETTLED", "COMPLETED"].includes(String(row.state)) ? 1 : 0,
        attempts: Number(row.attempts ?? 0),
      }))
    : [];
  const approvalColumn = tables.includes("release_approvals") ? column("release_approvals", ["approval_digest", "digest"]) : null;
  const approvals = tables.includes("release_approvals") && approvalColumn !== null
    ? db.prepare(`SELECT id, ${approvalColumn} AS digest FROM release_approvals ORDER BY id`).all()
        .map((row) => ({ id: String(row.id), digest: String(row.digest ?? "") }))
    : [];
  const tokenColumn = tables.includes("usage_records") ? column("usage_records", ["total_tokens", "tokens", "token_count"]) : null;
  const budgetUsed = Number(
    (tokenColumn !== null
      ? db.prepare(`SELECT COALESCE(SUM(${tokenColumn}), 0) AS n FROM usage_records`).get()
      : db.prepare("SELECT COUNT(*) AS n FROM usage_records").get())?.n ?? 0,
  );
  const evidenceHead = tables.includes("evidence")
    ? String((db.prepare("SELECT sha256 FROM evidence ORDER BY rowid DESC LIMIT 1").get() ?? {}).sha256 ?? "") || null
    : null;
  process.stdout.write(JSON.stringify({
    ok: true, tables, versions, counts, journalMode, integrity,
    tickets, outbox, approvals, budgetUsed, evidenceHead,
    budgetBasis: tokenColumn ?? "usage_records row count",
  }));
} finally {
  db.close();
}
