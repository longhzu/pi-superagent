import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import { KNOWN_PRODUCTION_ROOTS, evaluateIsolation, inspectDatabase } from "./isolation-policy.js";

const repoRoot = path.resolve(mkdtempSync(path.join(tmpdir(), "m3-isolation-repo-")));
const approvedRoot = path.resolve(mkdtempSync(path.join(tmpdir(), "m3-isolation-approved-")));

function base(overrides: Partial<Parameters<typeof evaluateIsolation>[0]> = {}) {
  return evaluateIsolation({
    home: path.join(approvedRoot, `home-${Math.random().toString(36).slice(2)}`),
    approvedRoot,
    repoRoot,
    allowExistingDatabase: false,
    extraForbiddenRoots: [],
    ...overrides,
  });
}

function seededDatabase(file: string, options: { tickets?: number; externalSources?: boolean } = {}): void {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE feature_flags(name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE tasks(id TEXT PRIMARY KEY);
    CREATE TABLE source_inbox_events(id TEXT PRIMARY KEY);`);
  db.prepare("INSERT INTO feature_flags(name, enabled, updated_at) VALUES ('externalSources', ?, 'now')")
    .run(options.externalSources ? 1 : 0);
  for (let index = 0; index < (options.tickets ?? 1); index += 1) {
    db.prepare("INSERT INTO tasks(id) VALUES (?)").run(`T-${index}`);
  }
  db.close();
}

describe("M3 acceptance home isolation policy", () => {
  it("accepts a fresh home inside the approved root and may only then write flags", () => {
    const verdict = base();
    assert.equal(verdict.ok, true, verdict.problems.join(" "));
    assert.equal(verdict.mayWriteFeatureFlags, true);
    assert.equal(verdict.existingDatabase.exists, false);
    assert.ok(verdict.databasePath.endsWith(path.join("control.db")));
  });

  it("requires an explicit approved root", () => {
    const verdict = base({ approvedRoot: "" });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.problems.some((problem) => problem.includes("PI_SUPERAGENT_M3_APPROVED_ROOT")));
  });

  it("refuses a home outside the approved root", () => {
    const outside = path.resolve(mkdtempSync(path.join(tmpdir(), "m3-isolation-outside-")));
    const verdict = base({ home: outside });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.problems.some((problem) => problem.includes("outside the approved root")));
  });

  it("refuses a symlinked home that escapes the approved root", () => {
    const linkDir = path.join(approvedRoot, `link-${Math.random().toString(36).slice(2)}`);
    const escapeTarget = path.resolve(mkdtempSync(path.join(tmpdir(), "m3-isolation-escape-")));
    let linked = false;
    try {
      symlinkSync(escapeTarget, linkDir, "junction");
      linked = true;
    } catch {
      try {
        symlinkSync(escapeTarget, linkDir, "dir");
        linked = true;
      } catch {
        linked = false;
      }
    }
    if (!linked) return;
    const verdict = base({ home: linkDir });
    assert.equal(verdict.ok, false, "a symlink must not redirect an acceptance home");
    assert.ok(verdict.problems.some((problem) => /symlink|outside the approved root/i.test(problem)),
      verdict.problems.join(" "));
  });

  it("refuses the repository var directory and every known production root", () => {
    const repoVar = path.join(repoRoot, "var");
    mkdirSync(repoVar, { recursive: true });
    const insideVar = base({ home: path.join(repoVar, "data"), approvedRoot: repoRoot });
    assert.equal(insideVar.ok, false);
    assert.ok(insideVar.problems.some((problem) => problem.includes("protected location")));

    for (const production of KNOWN_PRODUCTION_ROOTS) {
      const verdict = base({ home: path.join(production, "acceptance") });
      assert.equal(verdict.ok, false, production);
      assert.ok(verdict.problems.some((problem) => problem.includes("protected location")), production);
    }
  });

  it("honours operator supplied forbidden roots", () => {
    const verdict = base({
      home: path.join(approvedRoot, "nested"),
      approvedRoot: path.join(approvedRoot, "nested"),
      extraForbiddenRoots: [approvedRoot],
    });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.problems.some((problem) => problem.includes("protected location")), verdict.problems.join(" "));
  });

  it("refuses a non-empty database unless the operator confirms an isolated copy", () => {
    const home = path.join(approvedRoot, `existing-${Math.random().toString(36).slice(2)}`);
    mkdirSync(home, { recursive: true });
    seededDatabase(path.join(home, "control.db"), { tickets: 3, externalSources: true });

    const refused = base({ home });
    assert.equal(refused.ok, false);
    assert.ok(refused.problems.some((problem) => problem.includes("CONFIRM_ISOLATED_COPY")));
    assert.equal(refused.mayWriteFeatureFlags, false);

    const allowed = base({ home, allowExistingDatabase: true });
    assert.equal(allowed.ok, true, allowed.problems.join(" "));
    assert.equal(allowed.mayWriteFeatureFlags, false, "an existing database is never rewritten by this script");
    assert.equal(allowed.existingDatabase.tickets, 3);
  });

  it("refuses to enable externalSources on an existing database", () => {
    const home = path.join(approvedRoot, `flagged-${Math.random().toString(36).slice(2)}`);
    mkdirSync(home, { recursive: true });
    seededDatabase(path.join(home, "control.db"), { tickets: 1, externalSources: false });
    const verdict = base({ home, allowExistingDatabase: true });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.problems.some((problem) => problem.includes("will not enable it")), verdict.problems.join(" "));
  });

  it("inspects a database read-only and never creates one", () => {
    const dir = path.join(approvedRoot, `absent-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const missing = path.join(dir, "control.db");
    const report = inspectDatabase(missing);
    assert.equal(report.exists, false);
    assert.equal(report.bytes, 0);
    const raw = new DatabaseSync(missing);
    raw.exec("CREATE TABLE probe(x INTEGER)");
    raw.close();
    assert.ok(readFileSync(missing).length > 0);
    const inspected = inspectDatabase(missing);
    assert.equal(inspected.exists, true);
    assert.equal(inspected.hasSchema, false, "a file without the feature_flags table is not an acceptance database");
    const before = readFileSync(missing).length;
    inspectDatabase(missing);
    assert.equal(readFileSync(missing).length, before, "inspection never writes to the database");
  });
});
