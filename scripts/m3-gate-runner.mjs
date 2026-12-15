// Shared CLI reporting layer for the M3.1 acceptance gate scripts.
// All gate logic lives in apps/server/src/source/acceptance so it stays
// typechecked and covered by the vitest suite; these drivers only print.
export const INPUT_HELP = {
  common: [
    "PI_SUPERAGENT_M3_REPO                 dedicated GitHub test repository (owner/name)",
    "PI_SUPERAGENT_M3_TOKEN_ENV            NAME of the env var holding the repository-scoped App token",
    "PI_SUPERAGENT_M3_HOME                 acceptance ControlPlane home, inside the approved root",
    "PI_SUPERAGENT_M3_APPROVED_ROOT        the dedicated acceptance root the operator approved",
    "PI_SUPERAGENT_M3_PROJECT_ID           registered project that Source events route to",
    "",
    "Optional:",
    "PI_SUPERAGENT_M3_PROJECTS             policy file, when config/projects.yaml registers no project",
    "PI_SUPERAGENT_M3_API_BASE_URL         API base, defaults to https://api.github.com",
    "PI_SUPERAGENT_M3_APPROVED_API_ORIGIN  origin allowed to count as a live API (default https://api.github.com)",
    "PI_SUPERAGENT_M3_ALLOW_EXISTING_DB    CONFIRM_ISOLATED_COPY to reuse an isolated acceptance database",
    "PI_SUPERAGENT_M3_FORBIDDEN_ROOTS      extra colon/comma separated roots that must never be a home",
    "PI_SUPERAGENT_M3_REAL_AUTH_FILE       path to the broker credential file used by the Router model",
    "PI_SUPERAGENT_EVIDENCE_DIR            evidence root; runs land under <root>/runs/<runId>",
    "PI_SUPERAGENT_M3_RUN_ID               explicit runId (a colliding directory is never overwritten)",
    "PI_SUPERAGENT_M3_KEEP_WORKDIR=1       keep a rehearsal temp home for inspection",
    "--require-pass                        exit non-zero unless the gate really PASSes",
  ],
  semantic: [
    "",
    "S41 and S42 also need the production Router model path:",
    "PI_SUPERAGENT_M3_REAL_AUTH_FILE       existing credential file; its value is never read into a report",
    "PI_SUPERAGENT_SIMULATED must stay unset, otherwise the semantic level is NOT_RUN.",
  ],
  write: [
    "",
    "Write gates run in two phases. The script only prepares and hashes actions:",
    "PI_SUPERAGENT_M3_ISSUE_NUMBER         existing Issue the run may act on",
    "PI_SUPERAGENT_M3_ALLOW_EXTERNAL_WRITES set to CONFIRM_GITHUB_WRITE to permit approved real writes",
    "Then a human approves the listed actions through the Panel/API, and:",
    "PI_SUPERAGENT_M3_RESUME_RUN_ID=<runId> re-runs the same script to execute what was approved.",
  ],
  rehearsal: [
    "PI_SUPERAGENT_M3_LOCAL_FIXTURE=1      rehearsal on the in-process GitHub fixture; always NOT_RUN",
  ],
};

export function printResult(gate, result) {
  const report = result.report;
  const capabilities = report.capabilities ?? {};
  const lines = [];
  lines.push(`${gate} ${report.status} [${report.executionMode}/${report.phase}] host=${report.environment?.platform} node=${report.environment?.node}`);
  lines.push(`  runId:     ${report.runId}`);
  lines.push(`  evidence:  ${result.evidencePath}`);
  lines.push(`  sha256:    ${result.sha256}`);
  lines.push(`  candidate: ${report.candidate?.before?.commit ?? "unavailable"} tree ${report.candidate?.before?.tree ?? "?"} dirty ${report.candidate?.before?.dirty ? `yes (${report.candidate.before.dirtyCount})` : "no"}`);
  lines.push(`  transport: ${capabilities.transport ?? "?"} origin ${capabilities.apiOrigin ?? "?"} approved=${capabilities.apiOriginApproved === true}`);
  lines.push(`  semantic:  ${capabilities.semanticEvaluator ?? "?"} completions ${capabilities.semanticCompletions ?? 0}/${capabilities.semanticFailures ?? 0} failed`);
  lines.push(`  observed:  ${capabilities.realResponsesReceived ?? 0} live responses, ${capabilities.realWritesObserved ?? 0} live writes, ${capabilities.fixtureRequests ?? 0} fixture requests`);
  lines.push(`  flags:     simulated=${report.simulated} realSource=${capabilities.realExternalSourceExecuted === true} realSemantic=${capabilities.realSemanticEvaluationExecuted === true}`);
  if (report.resumesRunId) lines.push(`  resumes:   ${report.resumesRunId}`);
  if (report.pendingApproval?.actions?.length) {
    lines.push(`  pending:   ${report.pendingApproval.actions.length} action(s) awaiting human approval`);
    for (const action of report.pendingApproval.actions) {
      lines.push(`    - ${action.purpose} ${action.messageId} payload ${action.payloadDigest.slice(0, 12)} target ${action.targetDigest.slice(0, 12)}`);
    }
    lines.push(`  resume:    ${report.summary?.resumeCommand ?? `PI_SUPERAGENT_M3_RESUME_RUN_ID=${report.runId}`}`);
  }
  if (report.notRunReason) lines.push(`  reason:    ${report.notRunReason}`);
  for (const missing of report.missingInputs ?? []) lines.push(`  missing input: ${missing}`);
  const failed = (report.checks ?? []).filter((check) => !check.passed);
  for (const check of failed) lines.push(`  ${check.detail.startsWith("NOT_RUN") ? "NOT_RUN" : "FAILED"}: ${check.name} :: ${check.detail}`);
  lines.push(`  checks:    ${(report.checks ?? []).length - failed.length}/${(report.checks ?? []).length} passed`);
  return lines.join("\n");
}

export function usage(gate, extra = []) {
  return [
    `${gate} accepts the shared M3.1 inputs:`,
    ...INPUT_HELP.common,
    ...(extra.length > 0 ? extra : []),
    ...(gate === "S41" || gate === "S42" ? INPUT_HELP.semantic : []),
    ...(gate === "S43" || gate === "S44" || gate === "S48" ? INPUT_HELP.write : []),
    ...INPUT_HELP.rehearsal,
    "",
    "Evidence is write-once under verification/reports/evidence/runs/<runId>/ and binds the",
    "candidate commit, tree, dirty state, commands, exit codes and capability flags.",
    "Nothing here is sent over chat, committed, or written into a report; credentials are",
    "read from the named environment variable or file path only.",
  ].join("\n");
}
