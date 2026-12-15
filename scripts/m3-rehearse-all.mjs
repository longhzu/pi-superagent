// Batch A rehearsal driver for the M3.1 gate scripts.
//
// Why this exists: `node scripts/m3-s39-*.mjs` with no inputs resolves to mode "absent", runs zero
// assertions and still exits 0. Chaining six of those was therefore able to report a clean
// rehearsal while proving nothing, which is the same "exit 0 but nothing ran" hazard already
// recorded for BASE-M0 and BASE-STATIC. This driver pins the fixture switch, then refuses to call
// a rehearsal good unless every gate actually executed assertions and passed them, and unless every
// gate still reported NOT_RUN.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const GATES = [
  ["S39", "scripts/m3-s39-github-source.mjs"],
  ["S40", "scripts/m3-s40-lark-source.mjs"],
  ["S41", "scripts/m3-s41-filter-audit.mjs"],
  ["S42", "scripts/m3-s42-observe.mjs"],
  ["S43", "scripts/m3-s43-outbox-order.mjs"],
  ["S44", "scripts/m3-s44-exact-approval.mjs"],
  ["S48", "scripts/m3-s48-recovery-followup.mjs"],
];
const field = (text, name) => text.match(new RegExp(`^\\s*${name}:\\s*(.+)$`, "m"))?.[1]?.trim() ?? null;

const rows = [];
const problems = [];
for (const [gate, script] of GATES) {
  const child = spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PI_SUPERAGENT_M3_LOCAL_FIXTURE: "1" },
  });
  const stdout = child.stdout ?? "";
  const record = {
    gate,
    status: stdout.split("\n")[0]?.split(" ")[1] ?? "UNPRINTED",
    mode: stdout.split("\n")[0]?.match(/\[(.*?)\]/)?.[1] ?? "unknown",
    runId: field(stdout, "runId"),
    evidence: field(stdout, "evidence"),
    sha256: field(stdout, "sha256"),
    checks: field(stdout, "checks") ?? "0/0 passed",
    exitCode: child.status ?? -1,
  };
  const [passedText, totalText] = record.checks.split("/");
  record.checksPassed = Number(passedText);
  record.checksTotal = Number(totalText?.split(" ")[0]);
  if (record.exitCode !== 0) {
    problems.push(`${gate}: exited ${record.exitCode}; stderr ${(child.stderr ?? "").slice(0, 400)}`);
  }
  if (!record.evidence) {
    problems.push(`${gate}: printed no evidence path, so the rehearsal cannot be inspected`);
    rows.push(record);
    continue;
  }
  const report = JSON.parse(readFileSync(path.resolve(root, record.evidence), "utf8"));
  record.sealedStatus = report.status;
  record.sealedMode = report.executionMode;
  record.simulated = report.simulated;
  record.realSource = report.capabilities?.realExternalSourceExecuted === true;
  record.realSemantic = report.capabilities?.realSemanticEvaluationExecuted === true;
  record.candidate = report.candidate?.before?.commit ?? null;
  if (record.sealedMode !== "fixture-rehearsal" || report.phase !== "fixture") {
    problems.push(`${gate}: mode ${record.sealedMode}/${report.phase} is not fixture/fixture, so the rehearsal switch was not honoured`);
  }
  if (!(record.checksTotal > 0)) {
    problems.push(`${gate}: rehearsal ran zero assertions; an empty assertion set is never a pass`);
  }
  if (record.checksPassed !== record.checksTotal) {
    problems.push(`${gate}: ${record.checksPassed}/${record.checksTotal} rehearsal assertions passed`);
  }
  if (record.sealedStatus !== "NOT_RUN") {
    problems.push(`${gate}: sealed status ${record.sealedStatus}; a fixture rehearsal must never lift a gate`);
  }
  if (record.simulated !== true || record.realSource || record.realSemantic) {
    problems.push(`${gate}: capability flags claim real execution from a fixture rehearsal`);
  }
  rows.push(record);
}

for (const row of rows) {
  console.log(`${row.gate} ${row.sealedStatus ?? row.status} mode=${row.sealedMode ?? row.mode}`
    + ` checks=${row.checksPassed}/${row.checksTotal} exit=${row.exitCode}`
    + ` simulated=${row.simulated} realSource=${row.realSource} realSemantic=${row.realSemantic}`);
  console.log(`  runId ${row.runId}`);
  console.log(`  evidence ${row.evidence}`);
  console.log(`  sha256 ${row.sha256}`);
}
if (problems.length > 0) {
  console.error("REHEARSAL INTEGRITY FAILED:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exitCode = 1;
} else {
  console.log(`rehearsal integrity OK for ${rows.length} gates; every gate stayed NOT_RUN`);
}
