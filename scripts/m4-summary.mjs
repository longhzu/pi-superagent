#!/usr/bin/env node
// Rolls the eight M4 gates up into one table, so a reader sees which are proven locally and which are
// held by an external dependency. A NOT_RUN is reported, never rounded up.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const GATES = [
  ["S31", "scripts/m4-s31-compaction.mjs"],
  ["S32", "scripts/m4-s32-chain-of-recall.mjs"],
  ["S33", "scripts/m4-s33-memory-acl.mjs"],
  ["S34", "scripts/m4-s34-hindsight-service.mjs"],
  ["S35", "scripts/m4-s35-hindsight-degradation.mjs"],
  ["S36", "scripts/m4-s36-memory-injection.mjs"],
  ["S37", "scripts/m4-s37-watchdog-incident.mjs"],
  ["S38", "scripts/m4-s38-watchdog-permission.mjs"],
];
const field = (text, name) => text.match(new RegExp(`^\\s*${name}:\\s*(.+)$`, "m"))?.[1]?.trim() ?? null;

const rows = [];
let failures = 0;
for (const [gate, script] of GATES) {
  const child = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  const stdout = child.stdout ?? "";
  const status = stdout.split("\n")[0]?.split(" ")[1] ?? "UNPRINTED";
  const checks = field(stdout, "checks") ?? "0/0 passed";
  const [passed, total] = checks.split("/").map((value) => Number(value));
  const row = {
    gate,
    status,
    checks,
    exitCode: child.status ?? -1,
    runId: field(stdout, "runId"),
    evidence: field(stdout, "evidence"),
    sha256: field(stdout, "sha256"),
    reason: field(stdout, "reason") ?? "",
  };
  if (row.evidence && Number.isNaN(passed)) {
    // Fall back to the sealed file when the printer did not report counts.
    const sealed = JSON.parse(readFileSync(row.evidence, "utf8"));
    row.checks = `${sealed.checks.filter((check) => check.passed).length}/${sealed.checks.length} passed`;
  }
  if (status === "FAIL") failures += 1;
  rows.push(row);
}

console.log("M4 gate rollup (memory and watchdog)");
for (const row of rows) {
  console.log(`${row.gate} ${row.status.padEnd(7)} ${row.checks.padEnd(14)} exit=${row.exitCode}`);
  if (row.reason) console.log(`     ${row.reason.slice(0, 300)}`);
  console.log(`     evidence ${row.evidence}`);
  console.log(`     sha256   ${row.sha256}`);
}
const counts = rows.reduce(( tally, row) => ({ ...tally, [row.status]: (tally[row.status] ?? 0) + 1 }), {});
console.log(`totals: ${JSON.stringify(counts)}`);
if (failures > 0) {
  console.error(`${failures} M4 gate(s) reported FAIL`);
  process.exitCode = 1;
}
