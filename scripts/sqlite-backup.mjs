import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [source, destination] = process.argv.slice(2);
if (!source || !destination) {
  throw new Error("Usage: node scripts/sqlite-backup.mjs <source-db> <destination-db>");
}
if (!existsSync(source)) {
  process.stdout.write(`${JSON.stringify({ status: "SKIPPED", reason: "source_missing", source })}\n`);
  process.exit(0);
}
if (existsSync(destination)) throw new Error(`Backup destination already exists: ${destination}`);
mkdirSync(path.dirname(destination), { recursive: true });

const sourceDatabase = new DatabaseSync(source);
try {
  sourceDatabase.exec("PRAGMA busy_timeout=5000;");
  const sourceIntegrity = sourceDatabase.prepare("PRAGMA integrity_check").get();
  sourceDatabase.prepare("VACUUM INTO ?").run(destination);
  const migrations = sourceDatabase.prepare("SELECT version FROM schema_migrations ORDER BY version").all()
    .map((row) => Number(row.version));
  const backupDatabase = new DatabaseSync(destination, { readOnly: true });
  let backupIntegrity;
  try {
    backupIntegrity = backupDatabase.prepare("PRAGMA integrity_check").get();
  } finally {
    backupDatabase.close();
  }
  const sha256 = createHash("sha256").update(readFileSync(destination)).digest("hex");
  const evidence = {
    status: "PASS",
    source,
    backup: destination,
    sha256,
    sourceIntegrity,
    backupIntegrity,
    migrations,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(`${destination}.json`, `${JSON.stringify(evidence, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
} finally {
  sourceDatabase.close();
}
