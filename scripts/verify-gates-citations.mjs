#!/usr/bin/env node
// Checks that every gate row in verification/GATES.md actually resolves.
//
// The A-gate matrix already refuses to trust a citation it cannot read; the gate table did not, and two
// defects this month came from exactly that: an evidence claim pointing at a gitignored file, and a row
// whose sidecar disagreed with its bytes. This walker closes the gap for the human-readable table.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repo = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const ALLOWED = new Set(["PASS", "FAIL", "NOT_RUN"]);
const text = readFileSync(path.join(repo, "verification", "GATES.md"), "utf8");
const problems = [];
let rows = 0;
let citations = 0;

for (const line of text.split(/\r?\n/)) {
  if (!line.startsWith("| ") || line.startsWith("|--")) continue;
  const cells = line.split("|").map((cell) => cell.trim());
  if (cells.length !== 9) { problems.push(`row with ${cells.length - 2} cells: ${cells[1] || cells[2]}`); continue; }
  const gate = cells[1];
  // Table headers are not graded rows. The skip list named three headers, and the run-record tables added
  // since use "Id", so three header rows were being counted as verdicts: the checker reported 87 graded rows
  // where 84 exist. A count that includes its own column headings is wrong even when the verdicts are right.
  if (!gate || ["Gate", "Run", "Gate set", "Id"].includes(gate) || (cells[3] ?? "") === "Status") continue;
  rows += 1;
  const status = cells[3];
  const evidenceCell = cells[4];
  const hashCell = cells[5];
  const paths = [...evidenceCell.matchAll(/`([^`]+\.(?:json|log|txt|md|zip|js|jsonl))`/g)].map((match) => match[1])
    .filter((value) => !value.includes("{") && !value.includes("<") && !value.startsWith("http"));
  const hashes = [...hashCell.matchAll(/\b([a-f0-9]{64})\b/g)].map((match) => match[1]);
  const anchor = paths[0]?.includes("/") ? path.posix.dirname(paths[0]) : "reports/evidence";
  for (const cited of paths) {
    const key = cited.includes("/") ? cited : path.posix.join(anchor, cited);
    const base = key.startsWith("reports/") ? path.join(repo, "verification", key) : path.join(repo, key);
    citations += 1;
    if (!existsSync(base)) { problems.push(`${gate}: cited evidence does not exist: ${key}`); continue; }
    const index = paths.indexOf(cited);
    if (hashes.length === paths.length && index >= 0) {
      const actual = createHash("sha256").update(readFileSync(base)).digest("hex");
      if (actual !== hashes[index]) problems.push(`${gate}: ${key} hash differs, cited ${hashes[index]} actual ${actual}`);
    }
    if (existsSync(`${base}.sha256`)) {
      const claimed = readFileSync(`${base}.sha256`, "utf8").trim().split(/\s+/)[0].toLowerCase();
      const actual = createHash("sha256").update(readFileSync(base)).digest("hex");
      if (claimed !== actual) problems.push(`${gate}: ${key} disagrees with its own SHA-256 sidecar`);
    }
  }
  if (status && status !== "Status" && !ALLOWED.has(status)) {
    problems.push(`${gate}: status "${status}" is outside the declared PASS/FAIL/NOT_RUN vocabulary`);
  }
}

console.log(`GATES.md citation check: ${rows} graded rows, ${citations} evidence citations`);
if (problems.length === 0) {
  console.log("all citations resolve, every recorded hash matches the bytes, statuses are in vocabulary");
} else {
  for (const problem of problems) console.log(`PROBLEM: ${problem}`);
  process.exitCode = 1;
}
