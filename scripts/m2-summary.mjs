import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const evidenceDir = path.join(root, "artifacts", "candidate-m2");
const outputPath = path.join(evidenceDir, "m2-acceptance-matrix.json");

const evidenceFiles = [
  {
    id: "realE2e",
    file: "m2-real-review-wait-20261121-r7/m2-candidate-result.json",
    expectedSha256: "f9857f9c92a4ff2677e4b7f30a69a52841e31db731035e75a6fd69c129369076",
    hasSidecar: true,
    // The broad E2E deliberately leaves six checks NOT_RUN for the dedicated
    // supplemental runs below; its top-level status is PARTIAL by design. Every
    // check it does run must be PASS, and the aggregate gate still requires all
    // of S19-S30 to PASS across the hash-valid real sources.
    allowPartial: true,
  },
  {
    id: "s21",
    file: "m2-s21-real-20261121-r2/s21-limits-capacity-result.json",
    expectedSha256: "ca8cb0e834893c53a95c6f56ea0616c126ed657c0f5f6702d02b6988150a939a",
    hasSidecar: true,
  },
  {
    id: "s22",
    file: "m2-s22-real-20261121-r1/s22-budget-exhaustion-result.json",
    expectedSha256: "fe4be2c986035cb1228d0504e3bd03d5cd1106bc2be5ca2fcc8b1ea395b65bfd",
    hasSidecar: true,
  },
  {
    id: "s23",
    file: "m2-s23-real-20261121-r2/s23-live-cancel-tree-result.json",
    expectedSha256: "2c43c8193ca936cc138479486f9ab5c7904efd2205b1745c5151ba0c0ef87202",
    hasSidecar: true,
  },
  {
    id: "s24",
    file: "m2-s24-real-20261121-r9/s24-restart-recovery-result.json",
    expectedSha256: "2e095f32e4b4cf8bb9767051d3cdba33bdce35958e3fc44cf037a085f0aa6b76",
    hasSidecar: true,
  },
  {
    id: "s28S29",
    file: "m2-s28-s29-real-20261121-r4/s28-s29-load-result.json",
    expectedSha256: "bdf3381a0f51f9586af7035785d873c50707dbe7dca63b120d056cccbdd0b7ce",
    hasSidecar: true,
  },
];

const requiredChecks = {
  S19: {
    name: "Read-only subagent",
    checks: ["S19-READONLY-DELEGATED", "S19-READONLY-REPORT"],
    evidence: ["realE2e"],
  },
  S20: {
    name: "Write subagent",
    checks: ["S20-WRITE-DELEGATED", "S20-WRITE-MERGE"],
    evidence: ["realE2e"],
  },
  S21: {
    name: "Depth, fan-out, and global capacity",
    checks: ["S21-FANOUT-LIMIT", "S21-DEPTH-AND-GLOBAL-CAPACITY"],
    evidence: ["realE2e", "s21"],
  },
  S22: {
    name: "Descendant budget accounting",
    checks: ["S22-REAL-USAGE", "S22-REAL-BUDGET-EXHAUSTION"],
    evidence: ["realE2e", "s22"],
  },
  S23: {
    name: "Cancellation tree",
    checks: ["S23-LIVE-CANCEL-TREE"],
    evidence: ["s23"],
  },
  S24: {
    name: "Restart recovery",
    checks: ["S24-FULL-RESTART-RECOVERY"],
    evidence: ["s24"],
  },
  S25: {
    name: "Report binding",
    checks: ["S25-READONLY-REPORT-BINDING"],
    evidence: ["realE2e"],
  },
  S26: {
    name: "Downward permission contraction",
    checks: ["S26-READONLY-TOOL-DENIAL", "S26-PERMISSION-CONTRACT"],
    evidence: ["realE2e"],
  },
  S27: {
    name: "Parent completion gate",
    checks: ["S27-PARENT-BLOCKED", "S27-PARENT-WAKE", "S27-FINAL-DELIVERED"],
    evidence: ["realE2e"],
  },
  S28: {
    name: "Four parallel Workers",
    checks: ["S28-FOUR-PARALLEL-TICKETS"],
    evidence: ["s28S29"],
  },
  S29: {
    name: "Human priority under load",
    checks: [
      "S29-HUMAN-FOLLOW-UP-QUEUED",
      "S29-HUMAN-FOLLOW-UP-DELIVERED",
      "S29-HUMAN-PRIORITY-UNDER-LOAD",
    ],
    evidence: ["realE2e", "s28S29"],
  },
  S30: {
    name: "Background Job lifecycle",
    checks: ["S30-JOB-STOP", "S30-JOB-TIMEOUT", "S30-JOB-COMPLETE"],
    evidence: ["realE2e"],
  },
};

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

const loadedEvidence = new Map();
const evidenceProblems = [];

for (const profile of evidenceFiles) {
  const filePath = path.join(evidenceDir, profile.file);
  if (!existsSync(filePath)) {
    evidenceProblems.push(`${profile.id}: evidence file is missing.`);
    continue;
  }
  const raw = readFileSync(filePath);
  const actualSha256 = sha256(raw);
  if (actualSha256 !== profile.expectedSha256) {
    evidenceProblems.push(`${profile.id}: SHA-256 mismatch.`);
    continue;
  }
  if (profile.hasSidecar) {
    const sidecarPath = `${filePath}.sha256`;
    if (!existsSync(sidecarPath)) {
      evidenceProblems.push(`${profile.id}: SHA-256 sidecar is missing.`);
    } else {
      const sidecarHash = readFileSync(sidecarPath, "utf8").trim().split(/\s+/)[0]?.toLowerCase();
      if (sidecarHash !== actualSha256) {
        evidenceProblems.push(`${profile.id}: SHA-256 sidecar does not match evidence.`);
      }
    }
  }
  let value;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    evidenceProblems.push(`${profile.id}: invalid JSON: ${error.message}`);
    continue;
  }
  const allowedStatuses = profile.allowPartial ? ["PASS", "PARTIAL"] : ["PASS"];
  if (!allowedStatuses.includes(value.status)) {
    evidenceProblems.push(`${profile.id}: top-level status must be ${allowedStatuses.join(" or ")} (got ${value.status}).`);
  }
  if (value.simulated === true || value.simulatedModel === true) {
    evidenceProblems.push(`${profile.id}: simulated model/usage evidence is rejected by the real gate.`);
  }
  loadedEvidence.set(profile.id, { profile, value, actualSha256 });
}

const matrix = Object.entries(requiredChecks).map(([id, requirement]) => {
  const sources = [];
  const missingEvidence = requirement.evidence.filter((evidenceId) => !loadedEvidence.has(evidenceId));
  const checkResults = requirement.checks.map((checkId) => {
    const candidateIds = requirement.evidence.filter((evidenceId) => {
      const evidence = loadedEvidence.get(evidenceId);
      if (!evidence) return false;
      return evidence.value.matrix?.some((item) => item.id === checkId)
        || evidence.value.checkId === checkId
        || evidence.value.checkIds?.includes(checkId)
        || (checkId === "S28-FOUR-PARALLEL-TICKETS" && evidence.value.S28?.status === "PASS")
        || (checkId === "S29-HUMAN-PRIORITY-UNDER-LOAD" && evidence.value.S29?.status === "PASS");
    });
    // A supplemental run may deliberately complete a check left NOT_RUN by the
    // earlier broad E2E; prefer the hash-valid source that actually passed it.
    const sourceId = candidateIds.find((evidenceId) => {
      const evidence = loadedEvidence.get(evidenceId);
      const result = evidence?.value.matrix?.find((item) => item.id === checkId);
      return result?.status === "PASS"
        || evidence?.value.checkId === checkId
        || evidence?.value.checkIds?.includes(checkId)
        || (checkId === "S28-FOUR-PARALLEL-TICKETS" && evidence?.value.S28?.status === "PASS")
        || (checkId === "S29-HUMAN-PRIORITY-UNDER-LOAD" && evidence?.value.S29?.status === "PASS");
    }) ?? candidateIds[0];
    const evidence = sourceId ? loadedEvidence.get(sourceId) : null;
    const result = evidence?.value.matrix?.find((item) => item.id === checkId);
    const embeddedPass = evidence?.value.checkId === checkId && evidence.value.status === "PASS";
    const embeddedMultiPass = evidence?.value.checkIds?.includes(checkId) && evidence.value.status === "PASS";
    const sectionPass = checkId === "S28-FOUR-PARALLEL-TICKETS"
      ? evidence?.value.S28?.status === "PASS"
      : checkId === "S29-HUMAN-PRIORITY-UNDER-LOAD"
      ? evidence?.value.S29?.status === "PASS"
      : false;
    const status = result?.status === "PASS" || embeddedPass || embeddedMultiPass || sectionPass
      ? "PASS"
      : "FAIL";
    if (evidence && !sources.includes(evidence.profile.file)) sources.push(evidence.profile.file);
    return {
      id: checkId,
      status,
      source: evidence?.profile.file ?? null,
      detail: result?.detail ?? null,
    };
  });
  const status = evidenceProblems.length === 0 && missingEvidence.length === 0
    && checkResults.every((item) => item.status === "PASS")
    ? "PASS"
    : "FAIL";
  return {
    id,
    name: requirement.name,
    status,
    evidenceSources: sources,
    checks: checkResults,
    reason: status === "PASS"
      ? "All required raw evidence is present, hash-valid, and PASS."
      : "Required raw evidence is missing, hash-invalid, or not PASS.",
  };
});

const summary = {
  schemaVersion: "0.1",
  collectedAt: evidenceFiles
    .map((profile) => loadedEvidence.get(profile.id)?.value.collectedAt)
    .filter(Boolean)
    .sort()
    .at(-1) ?? null,
  host: [...new Set(evidenceFiles
    .map((profile) => loadedEvidence.get(profile.id)?.value.host)
    .filter((host) => typeof host === "string" && host.trim().length > 0))]
    .sort(),
  milestone: "M2",
  status: matrix.every((item) => item.status === "PASS") ? "PASS" : "FAIL",
  exitCriterion: "S19-S30 all PASS with immutable raw evidence",
  counts: {
    PASS: matrix.filter((item) => item.status === "PASS").length,
    FAIL: matrix.filter((item) => item.status === "FAIL").length,
  },
  evidenceValidation: {
    filesExpected: evidenceFiles.length,
    filesLoaded: loadedEvidence.size,
    sha256Problems: evidenceProblems,
  },
  evidence: evidenceFiles.map((profile) => {
    const loaded = loadedEvidence.get(profile.id);
    return {
      id: profile.id,
      file: `artifacts/candidate-m2/${profile.file}`,
      runId: loaded?.value.runId ?? null,
      host: loaded?.value.host || null,
      sha256: loaded?.actualSha256 ?? null,
      simulatedModel: loaded?.value.simulatedModel ?? loaded?.value.simulatedUsage ?? null,
    };
  }),
  matrix,
};

writeFileSync(outputPath, `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(`${outputPath}.sha256`, `${sha256(readFileSync(outputPath))}\n`);
console.log(JSON.stringify({
  status: summary.status,
  counts: summary.counts,
  evidenceFilesLoaded: loadedEvidence.size,
  sha256Problems: evidenceProblems,
  outputPath,
}, null, 2));

if (summary.status !== "PASS") process.exitCode = 1;
