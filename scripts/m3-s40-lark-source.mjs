#!/usr/bin/env node
// Gate S40 - live Feishu Source ingestion: receipt, deduplication, thread attribution and cursor
// resumption. Run `npm run build` first. Without a dedicated acceptance chat and app credentials this
// reports NOT_RUN, never a simulated PASS.
import process from "node:process";
import { LARK_REQUIRED_INPUTS, runLarkGate } from "../apps/server/dist/source/acceptance/lark-acceptance-harness.js";

if (process.argv.includes("--help")) {
  console.log([
    "S40 accepts the shared Feishu inputs:",
    ...Object.entries(LARK_REQUIRED_INPUTS).map(([name, description]) => `${name.padEnd(34)} ${description}`),
    "",
    "Optional:",
    "PI_SUPERAGENT_LARK_API_BASE_URL      API base, defaults to https://open.feishu.cn",
    "PI_SUPERAGENT_LARK_APPROVED_ORIGIN   origin allowed to count as live (default https://open.feishu.cn)",
    "PI_SUPERAGENT_LARK_ALLOW_EXISTING_DB CONFIRM_ISOLATED_COPY to reuse an isolated acceptance database",
    "PI_SUPERAGENT_LARK_FORBIDDEN_ROOTS   extra colon/comma separated roots that must never be a home",
    "PI_SUPERAGENT_LARK_ALLOW_EXTERNAL_WRITES CONFIRM_FEISHU_WRITE to permit approved Feishu replies",
    "PI_SUPERAGENT_EVIDENCE_DIR           evidence root; runs land under <root>/runs/<runId>",
    "PI_SUPERAGENT_M3_LOCAL_FIXTURE=1     rehearsal on the loopback Feishu fixture; always NOT_RUN",
    "--require-pass                       exit non-zero unless the gate really PASSes",
    "",
    "Credentials are referenced by environment variable NAME only; no value is read into a report.",
  ].join("\n"));
  process.exit(0);
}

const result = await runLarkGate({ rootDir: process.cwd(), argv: process.argv.slice(2) });
const report = result.report;
const lines = [];
lines.push(`S40 ${report.status} [${report.executionMode}/${report.phase}] host=${report.environment.platform} node=${report.environment.node}`);
lines.push(`  runId:     ${report.runId}`);
lines.push(`  evidence:  ${result.evidencePath}`);
lines.push(`  sha256:    ${result.sha256}`);
lines.push(`  candidate: ${report.candidate?.before?.commit ?? "unavailable"}`);
lines.push(`  transport: ${report.capabilities.transport} origin ${report.capabilities.apiOrigin ?? "?"} approved=${report.capabilities.apiOriginApproved === true}`);
lines.push(`  events:    received ${report.summary.received}, duplicate ${report.summary.duplicate}, skipped ${report.summary.skipped}, cursors ${report.summary.cursors}`);
lines.push(`  flags:     simulated=${report.simulated} realSource=${report.capabilities.realExternalSourceExecuted === true}`);
if (report.notRunReason) lines.push(`  reason:    ${report.notRunReason}`);
for (const missing of report.missingInputs ?? []) lines.push(`  missing input: ${missing}`);
for (const failed of report.checks.filter((check) => !check.passed)) lines.push(`  FAILED: ${failed.name} :: ${failed.detail}`);
lines.push(`  checks:    ${report.checks.filter((check) => check.passed).length}/${report.checks.length} passed`);
console.log(lines.join("\n"));
process.exitCode = result.exitCode;
