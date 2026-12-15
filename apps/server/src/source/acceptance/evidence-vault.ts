/**
 * Evidence vault for the M3.1 acceptance scripts.
 *
 * Each run gets its own runId directory, evidence is write-once, and every
 * report is bound to the exact candidate it was produced from. A corrected run
 * therefore produces new files instead of editing hashed evidence.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface CandidateSnapshot {
  capturedAt: string;
  gitAvailable: boolean;
  commit: string | null;
  tree: string | null;
  branch: string | null;
  dirty: boolean;
  dirtyCount: number;
  dirtyDigest: string | null;
  gitError: string | null;
}

export interface CommandRecord {
  argv: string;
  exitCode: number;
  startedAt: string;
  endedAt: string;
}

export interface RunVault {
  runId: string;
  dir: string;
  evidenceRoot: string;
}

export interface SealedEvidence {
  evidencePath: string;
  sha256: string;
}

/**
 * Sealed evidence must not publish an absolute machine path.
 *
 * Windows 8.3 short names make a "strip the home prefix" rule unreliable, so only
 * the final path segment is published. POSIX roots are matched both as bare roots
 * (os.tmpdir() is exactly "/tmp" on Linux) and with either separator, because a
 * Windows-authored rule that only accepts "/tmp/" silently leaks "/tmp\foo".
 */
// Three bounded alternatives, and the bounds are the whole point:
//  - a POSIX private root must start a token and be a complete first segment, so
//    "https://api.github.com/repos" is left alone while "/tmp" and "/home/operator/x" go;
//  - a drive root must not be glued to a word character, so the "s:/" inside
//    "https://" never matches (an earlier draft turned the API origin into garbage);
//  - a UNC root keeps its server component.
const POSIX_ROOT = "home|Users|users|root|tmp|var|opt|srv|private|run|mnt|media|proc|dev|SysRoot";
const ABSOLUTE_PATH = new RegExp(
  "(?:^|(?<=[\\s\"')=,]))/(?:" + POSIX_ROOT + ")(?![\\w.-])[^\\s\"',)\\]]*"
  + "|(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^\\s\"',)\\]]*"
  + "|\\\\\\\\[A-Za-z0-9._-]+[^\\s\"',)\\]]*",
  "g",
);

export function scrubPaths(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(ABSOLUTE_PATH, (match) => {
    const trimmed = match.replace(/[.,;:]+$/, "");
    const segments = trimmed.split(/[\\/]+/).filter((segment) => segment.length > 0);
    const name = segments[segments.length - 1] ?? "root";
    return `<path:${name}>`;
  });
}

function git(rootDir: string, args: string[]): string {
  return execFileSync("git", ["-C", rootDir, "-c", `safe.directory=${rootDir}`, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? process.env.USERPROFILE ?? "",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

/** Read-only capture of what this run is actually verifying. */
export function captureCandidate(rootDir: string): CandidateSnapshot {
  const capturedAt = new Date().toISOString();
  try {
    const status = git(rootDir, ["status", "--porcelain=v1", "--untracked-files=normal"]);
    const entries = status.split(/\r?\n/).filter((line) => line.trim() !== "");
    return {
      capturedAt,
      gitAvailable: true,
      commit: git(rootDir, ["rev-parse", "HEAD"]),
      tree: git(rootDir, ["rev-parse", "HEAD^{tree}"]),
      branch: git(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]),
      dirty: entries.length > 0,
      dirtyCount: entries.length,
      dirtyDigest: createHash("sha256").update(entries.join("\n")).digest("hex"),
      gitError: null,
    };
  } catch (error) {
    return {
      capturedAt,
      gitAvailable: false,
      commit: null,
      tree: null,
      branch: null,
      dirty: false,
      dirtyCount: 0,
      dirtyDigest: null,
      gitError: (error instanceof Error ? error.message : String(error)).slice(0, 400),
    };
  }
}

export function formatRunId(at = new Date()): string {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

/** Creates a fresh run directory. An existing runId is never reused or overwritten. */
export function createRunVault(options: { evidenceRoot: string; runId?: string }): RunVault {
  const runId = options.runId?.trim() || formatRunId();
  if (!/^[A-Za-z0-9._-]{8,80}$/.test(runId)) throw new Error(`Unsafe runId: ${runId}`);
  const evidenceRoot = path.resolve(options.evidenceRoot);
  const runsRoot = path.join(evidenceRoot, "runs");
  const dir = path.join(runsRoot, runId);
  if (existsSync(dir)) throw new Error(`Run directory ${dir} already exists; evidence is never overwritten. Use a new runId.`);
  // The runs container may be created, but the run directory itself never is twice.
  if (!existsSync(runsRoot)) mkdirSync(runsRoot, { recursive: true, mode: 0o755 });
  mkdirSync(dir, { recursive: false, mode: 0o755 });
  return { runId, dir, evidenceRoot };
}

export function resolveRunVault(options: { evidenceRoot: string; runId: string }): RunVault {
  const dir = path.join(path.resolve(options.evidenceRoot), "runs", options.runId);
  if (!existsSync(dir)) throw new Error(`Resume run ${options.runId}: no evidence directory at ${dir}.`);
  return { runId: options.runId, dir, evidenceRoot: path.resolve(options.evidenceRoot) };
}

/**
 * Write-once JSON evidence plus its SHA-256 sidecar. Every payload is serialized
 * and then scrubbed, because error text and isolation messages can echo an
 * absolute path from the operator's machine.
 */
export function sealEvidence(
  vault: RunVault,
  fileName: string,
  payload: unknown,
  scrub: (text: string) => string = scrubPaths,
): SealedEvidence {
  if (!/^[A-Za-z0-9._-]+\.json$/.test(fileName)) throw new Error(`Unsafe evidence file name: ${fileName}`);
  const evidencePath = path.join(vault.dir, fileName);
  if (existsSync(evidencePath)) throw new Error(`Evidence ${evidencePath} is already sealed; a corrected run must write a new file.`);
  const text = `${scrub(JSON.stringify(payload, null, 2))}\n`;
  writeFileSync(evidencePath, text, { encoding: "utf8", mode: 0o600 });
  const sha256 = createHash("sha256").update(text).digest("hex");
  writeFileSync(`${evidencePath}.sha256`, `${sha256}\n`, { encoding: "utf8", mode: 0o600 });
  return { evidencePath, sha256 };
}

export function readSealedEvidence<T>(vault: RunVault, fileName: string): T {
  const evidencePath = path.join(vault.dir, fileName);
  const raw = readFileSync(evidencePath, "utf8");
  const expected = readFileSync(`${evidencePath}.sha256`, "utf8").trim();
  const actual = createHash("sha256").update(raw).digest("hex");
  if (actual !== expected) throw new Error(`Sealed evidence ${fileName} no longer matches its SHA-256 (${actual} != ${expected}).`);
  return JSON.parse(raw) as T;
}

export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
