#!/usr/bin/env node
// Evidence durability check. The ledger's own claim is that sealed evidence "travels with the repository",
// and the archived set was found to break that claim: sidecars were committed while their bodies lived only in
// a gitignored tree. A citation whose bytes are not in the repository is not evidence, it is a promise.
//
// Fails on: a sidecar with no body, a body that does not match its sidecar, a body that exists on disk but is
// not tracked by git, and an empty evidence directory.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { sumsFileIssues } from "./evidence-sums-format.mjs";

const root = process.argv[2] ?? path.resolve(import.meta.dirname, "..");
const evidenceRoot = path.join(root, "verification", "reports", "evidence");

function walk(directory, out = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// Seals describe candidate (index) bytes, which may differ from CRLF checkout bytes.
// Independently reject tracked working-tree changes below: index presence and tracked membership
// do not prove that the on-disk evidence still matches the candidate.
const blobCache = new Map();
function committedDigest(relative) {
  if (blobCache.has(relative)) return blobCache.get(relative);
  // Prefer staged candidate bytes before commit; otherwise compare against HEAD as before.
  const staged = spawnSync("git", ["-C", root, "show", `:${relative}`], { maxBuffer: 64 * 1024 * 1024, encoding: "buffer" });
  const result = staged.status === 0 ? staged : spawnSync("git", ["-C", root, "cat-file", "blob", `HEAD:${relative}`], { maxBuffer: 64 * 1024 * 1024, encoding: "buffer" });
  const digest = result.status === 0 ? createHash("sha256").update(result.stdout).digest("hex") : null;
  blobCache.set(relative, digest);
  return digest;
}
function digestOf(file) {
  const relative = path.relative(root, file).split(path.sep).join("/");
  return committedDigest(relative) ?? sha256(file);
}
const files = existsSync(evidenceRoot) ? walk(evidenceRoot) : [];
const tracked = new Set(
  execFileSync("git", ["-C", root, "ls-files", "verification/reports/evidence"], { encoding: "utf8" })
    .split("\n").filter(Boolean).map((line) => path.join(root, line)),
);

const problems = [];
// Git applies the repository's text/EOL rules instead of treating CRLF checkout as tampering.
// Include deletions and sidecars/indexes, even when the filesystem walk cannot see a removed file.
const drift = execFileSync("git", ["-C", root, "diff", "--no-ext-diff", "--name-only", "-z", "--", "verification/reports/evidence"], { encoding: "utf8" });
for (const relative of drift.split("\0").filter(Boolean)) {
  problems.push('working-tree drift from index: ' + relative);
}
const stats = { bodies: 0, sidecars: 0, sumsFiles: 0, sumsRecords: 0, verified: 0, untrackedBodies: 0 };

for (const file of files) {
  const base = path.basename(file);
  if (base === "SHA256SUMS.txt") {
    stats.sumsFiles++;
    // Operator audit 2026-12-01: an index that cannot be read line by line seals nothing. This used to be
    // counted and never parsed, which is how a q43-os file holding eight records on one line - one hash fused
    // to the preceding filename - passed every check this script ran.
    const relative = path.relative(root, file).split(path.sep).join("/");
    const { records, problems: indexProblems } = sumsFileIssues(
      readFileSync(file, "utf8"), relative,
      (name) => existsSync(path.join(path.dirname(file), name)),
    );
    stats.sumsRecords += records.length;
    for (const problem of indexProblems) problems.push(`unparseable evidence index: ${problem}`);
    continue;
  }
  if (base.endsWith(".sha256")) {
    stats.sidecars++;
    const body = file.slice(0, -".sha256".length);
    if (!existsSync(body)) {
      problems.push(`orphan sidecar, no body on disk: ${path.relative(root, file)}`);
      continue;
    }
    const recorded = readFileSync(file, "utf8").trim().split(/\s+/)[0].toLowerCase();
    const actual = digestOf(body);
    if (recorded !== actual) {
      problems.push(`sidecar mismatch for ${path.relative(root, body)}: recorded ${recorded.slice(0, 16)}..., committed ${actual.slice(0, 16)}...`);
    } else stats.verified++;
    if (!tracked.has(body)) problems.push(`body verified but not tracked by git, so it does not travel with the repository: ${path.relative(root, body)}`);
    continue;
  }
  stats.bodies++;
  if (!tracked.has(file)) {
    stats.untrackedBodies++;
    problems.push(`untracked evidence body: ${path.relative(root, file)}`);
  }
  const sidecar = `${file}.sha256`;
  const sums = path.join(path.dirname(file), "SHA256SUMS.txt");
  // trimEnd matters: SHA256SUMS.txt written by PowerShell ends each line with CRLF, so a raw endsWith
  // comparison never matched and healthy evidence was reported as having no digest coverage.
  const wanted = `  ${path.basename(file)}`;
  const covered = existsSync(sidecar)
    || (existsSync(sums) && readFileSync(sums, "utf8").split("\n").some((line) => line.trimEnd().endsWith(wanted)));
  if (!covered) problems.push(`body has neither a .sha256 sidecar nor a SHA256SUMS entry: ${path.relative(root, file)}`);
  const storedBytes = committedDigest(path.relative(root, file).split(path.sep).join("/"));
  if (storedBytes === null ? statSync(file).size === 0 : false) problems.push(`empty evidence body: ${path.relative(root, file)}`);
}

if (!files.length) problems.push("no evidence files found at all");

console.log(`evidence durability: ${stats.bodies} bodies, ${stats.sidecars} sidecars, ${stats.sumsFiles} SHA256SUMS files`
  + ` (${stats.sumsRecords} parsed records), ${stats.verified} sidecar-verified, ${stats.untrackedBodies} untracked`);
// Report every problem, grouped, and keep the counts machine-readable. A truncated list is how a ledger row
// ends up saying "a few gaps" about two hundred of them.
const byKind = new Map();
for (const problem of problems) {
  const kind = problem.startsWith("orphan sidecar") ? "orphan-sidecar"
    : problem.startsWith("working-tree drift") ? "working-tree-drift"
    : problem.startsWith("sidecar mismatch") ? "sidecar-mismatch"
    : problem.startsWith("untracked evidence body") ? "untracked-body"
    : problem.startsWith("body verified but not tracked") ? "verified-but-untracked"
    : problem.startsWith("body has neither") ? "no-digest-coverage"
    : problem.startsWith("empty evidence body") ? "empty-body"
    : problem.startsWith("unparseable evidence index") ? "unparseable-index"
    : "other";
  byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
}
const counts = [...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([kind, count]) => `${kind}=${count}`).join(", ");
console.log(`problem kinds: ${counts || "none"}`);
// A verification script that writes into the tracked tree breaks the property it is checking: running it
// inside a clone made that clone dirty, so the very next run recorded candidate.dirty=true and could not be
// cited. Reports therefore land under an ignored path unless the operator asks for a specific location.
const reportDir = process.env.PI_SUPERAGENT_VERIFY_REPORT_DIR
  ?? path.join(root, "artifacts", "evidence-durability");
mkdirSync(reportDir, { recursive: true });

if (problems.length) {
  const report = path.join(reportDir, "EVIDENCE-DURABILITY-PROBLEMS.txt");
  writeFileSync(report, `${problems.map((problem) => `PROBLEM: ${problem}`).join("\n")}\n`);
  console.log(`full list written to ${path.relative(root, report)} (${problems.length} lines)`);

  // Orphan sidecars are a distinct kind of finding: the digest survived, the bytes did not. Listing them with
  // what was recorded is the only honest form, because the alternative is a silent count.
  const orphans = problems.filter((problem) => problem.startsWith("orphan sidecar"));
  if (orphans.length) {
    const lines = orphans.map((problem) => {
      const relative = problem.slice("orphan sidecar, no body on disk: ".length);
      const sidecarPath = path.join(root, relative);
      const recorded = existsSync(sidecarPath) ? readFileSync(sidecarPath, "utf8").trim() : "(unreadable)";
      return `- \`${relative}\` - recorded SHA-256 \`${recorded}\``;
    });
    const register = [
      "# Evidence losses: sidecars whose body is not in the repository",
      "",
      "Written by `npm run verify:evidence`. Each line is a digest that was committed under `legacy/` while the",
      "bytes it describes were never committed, or were lost. They are listed rather than deleted, and they are",
      "not recoverable here: the archived snapshots are out of bounds by standing instruction, so reconstructing",
      "a body from a zip and presenting it as the original would be exactly the substitution this ledger exists",
      "to prevent. No row in `GATES.md` cites any of these, which is why they are losses rather than broken claims,",
      "and `BASE-EVIDENCE` stays FAIL while any remain.",
      "",
      `Total: ${orphans.length}`,
      "",
      ...lines,
      "",
    ].join("\n");
    const lossPath = path.join(reportDir, "EVIDENCE-LOSSES.md");
    writeFileSync(lossPath, register);
    console.log(`loss register written to ${path.relative(root, lossPath)} (${orphans.length} entries)`);
  }
  console.log(`EVIDENCE_DURABILITY=FAIL (${problems.length} problems)`);
  process.exit(1);
}
console.log("every evidence body exists, is tracked, and is covered by a matching digest");
console.log("EVIDENCE_DURABILITY=PASS");
