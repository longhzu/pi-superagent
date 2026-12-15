/**
 * Home isolation policy for real M3.1 acceptance runs.
 *
 * A real gate run may only touch a database inside a root the operator has
 * explicitly approved, and it must never silently enable a Feature Flag on a
 * database it did not create. Every rejection names the input a human has to
 * provide; nothing here guesses a location.
 */
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Install locations this project has actually deployed to, from the Linux13 acceptance record. */
export const KNOWN_PRODUCTION_ROOTS: readonly string[] = [
  "/opt/pi-superagent",
];

export interface IsolationRequest {
  /** PI_SUPERAGENT_M3_HOME */
  home: string;
  /** PI_SUPERAGENT_M3_APPROVED_ROOT: the dedicated acceptance root the operator approved. */
  approvedRoot: string;
  /** Repository root, whose var/ directory is the local deployment root. */
  repoRoot: string;
  /** PI_SUPERAGENT_M3_ALLOW_EXISTING_DB === "CONFIRM_ISOLATED_COPY" */
  allowExistingDatabase: boolean;
  /** PI_SUPERAGENT_M3_FORBIDDEN_ROOTS: extra colon- or comma-separated roots supplied by the operator. */
  extraForbiddenRoots: string[];
}

export interface ExistingDatabaseReport {
  exists: boolean;
  bytes: number;
  hasSchema: boolean;
  tickets: number;
  sourceEvents: number;
  externalSourcesEnabled: boolean;
}

export interface IsolationVerdict {
  ok: boolean;
  problems: string[];
  requestedHome: string;
  resolvedHome: string;
  databasePath: string;
  /** True only when this run creates the database itself and may set flags on it. */
  mayWriteFeatureFlags: boolean;
  existingDatabase: ExistingDatabaseReport;
}

function normalize(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Resolves a path through every existing ancestor while keeping the missing tail,
 * so a symlink cannot redirect a check and a non-existent root never collapses into
 * its parent. Collapsing would degenerate into a drive root on Windows and then
 * reject every home as "overlapping" it.
 */
function canonicalize(target: string): { resolved: string; existed: boolean } {
  const absolute = path.resolve(target);
  if (existsSync(absolute)) {
    try {
      return { resolved: realpathSync(absolute), existed: true };
    } catch {
      return { resolved: absolute, existed: true };
    }
  }
  let current = absolute;
  const tail: string[] = [];
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return { resolved: absolute, existed: false };
    tail.unshift(path.basename(current));
    current = parent;
    if (existsSync(current)) {
      let base = current;
      try {
        base = realpathSync(current);
      } catch {
        base = current;
      }
      return { resolved: path.resolve(base, ...tail), existed: false };
    }
  }
}

/** Reads a candidate database without writing to it, so a wrong path is never mutated. */
export function inspectDatabase(databasePath: string): ExistingDatabaseReport {
  const absent: ExistingDatabaseReport = {
    exists: false, bytes: 0, hasSchema: false, tickets: 0, sourceEvents: 0, externalSourcesEnabled: false,
  };
  if (!existsSync(databasePath)) return absent;
  const stat = statSync(databasePath);
  if (!stat.isFile() || stat.size === 0) {
    return { ...absent, exists: true, bytes: stat.size };
  }
  let handle: DatabaseSync | null = null;
  try {
    handle = new DatabaseSync(databasePath, { readOnly: true });
    const table = handle.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='feature_flags'")
      .get() as { name?: string } | undefined;
    if (!table?.name) {
      return { ...absent, exists: true, bytes: stat.size, hasSchema: false };
    }
    const count = (sql: string): number => {
      try {
        return Number((handle!.prepare(sql).get() as { count: number }).count);
      } catch {
        return 0;
      }
    };
    const flag = handle.prepare("SELECT enabled FROM feature_flags WHERE name='externalSources'")
      .get() as { enabled?: number } | undefined;
    return {
      exists: true,
      bytes: stat.size,
      hasSchema: true,
      tickets: count("SELECT COUNT(*) AS count FROM tasks"),
      sourceEvents: count("SELECT COUNT(*) AS count FROM source_inbox_events"),
      externalSourcesEnabled: Number(flag?.enabled ?? 0) === 1,
    };
  } catch {
    // An unreadable file still counts as an existing database: it is never opened for writes.
    return { ...absent, exists: true, bytes: stat.size, hasSchema: true };
  } finally {
    handle?.close();
  }
}

export function evaluateIsolation(request: IsolationRequest): IsolationVerdict {
  const problems: string[] = [];
  const requestedHome = request.home.trim();
  const approvedRoot = request.approvedRoot.trim();
  const repoVar = path.join(path.resolve(request.repoRoot), "var");

  const base: IsolationVerdict = {
    ok: false,
    problems,
    requestedHome,
    resolvedHome: "",
    databasePath: "",
    mayWriteFeatureFlags: false,
    existingDatabase: inspectDatabase(""),
  };

  if (!requestedHome) {
    problems.push("PI_SUPERAGENT_M3_HOME is required and must point inside the approved acceptance root.");
    return base;
  }
  if (!approvedRoot) {
    problems.push("PI_SUPERAGENT_M3_APPROVED_ROOT is required: name the dedicated acceptance root the operator approved for this run.");
    return base;
  }

  const resolvedHomeRaw = path.resolve(requestedHome);
  if (lstatSafe(resolvedHomeRaw)?.isSymbolicLink()) {
    problems.push(`PI_SUPERAGENT_M3_HOME ${resolvedHomeRaw} is itself a symlink; a real run refuses a symlinked acceptance home.`);
  }

  const approved = canonicalize(approvedRoot);
  const home = canonicalize(resolvedHomeRaw);
  const approvedResolved = normalize(approved.resolved);
  const homeResolved = normalize(home.resolved);

  if (!approved.existed) {
    problems.push(`Approved acceptance root ${path.resolve(approvedRoot)} does not exist; create it first so the run cannot drift onto another directory.`);
  }
  if (!isInside(homeResolved, approvedResolved)) {
    problems.push(`PI_SUPERAGENT_M3_HOME resolves to ${home.resolved}, outside the approved root ${approved.resolved}. A symlink or typo must not redirect the run.`);
  }

  const forbidden = [
    ...KNOWN_PRODUCTION_ROOTS,
    repoVar,
    path.resolve(request.repoRoot),
    ...request.extraForbiddenRoots.filter((entry) => entry.trim() !== ""),
  ].map((entry) => normalize(canonicalize(entry).resolved));
  const hit = forbidden.find((entry) => isInside(homeResolved, entry) || isInside(entry, homeResolved));
  if (hit !== undefined) {
    problems.push(`PI_SUPERAGENT_M3_HOME overlaps a protected location (${hit}). Real gate runs may not use production or repository deployment roots.`);
  }

  const databasePath = path.join(resolvedHomeRaw, "control.db");
  const existingDatabase = inspectDatabase(databasePath);
  if (existingDatabase.exists && existingDatabase.bytes > 0) {
    if (!request.allowExistingDatabase) {
      problems.push(`A non-empty acceptance database already exists at ${databasePath} (${existingDatabase.bytes} bytes, ${existingDatabase.tickets} Ticket(s)). Set PI_SUPERAGENT_M3_ALLOW_EXISTING_DB=CONFIRM_ISOLATED_COPY only for an isolated copy you intend to resume.`);
    } else if (!existingDatabase.hasSchema) {
      problems.push(`${databasePath} exists but is not a readable Pi SuperAgent database; refusing to write into it.`);
    }
  }

  const createdFresh = !existingDatabase.exists || existingDatabase.bytes === 0;
  if (!createdFresh && existingDatabase.hasSchema && !existingDatabase.externalSourcesEnabled) {
    problems.push(`externalSources is disabled in the existing acceptance database. This script will not enable it; turn the Flag on through the Panel in that isolated home, or point PI_SUPERAGENT_M3_HOME at a fresh directory.`);
  }

  const ok = problems.length === 0;
  return {
    ok,
    problems,
    requestedHome,
    resolvedHome: home.resolved,
    databasePath,
    mayWriteFeatureFlags: ok && createdFresh,
    existingDatabase,
  };
}

function lstatSafe(target: string) {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}
