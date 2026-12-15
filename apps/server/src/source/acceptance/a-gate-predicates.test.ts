import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// Regression cover for the two A-gate assertions re-anchored on 2026-11-26 (A39 content binding,
// A47/A39 target-host approval) and for the stale-host downgrade that keeps the derived matrix
// from reading another machine's artifacts as a current verdict. The point of these tests is that
// re-anchoring removed a run-specific constant without weakening any requirement, so most cases
// assert a refusal.
// apps/server/src/source/acceptance/<file> -> up six levels is the repository root.
const repoRoot = path.resolve(fileURLToPath(import.meta.url),
  "..", "..", "..", "..", "..", "..");
const summaryScript = path.join(repoRoot, "scripts", "acceptance-summary.mjs");
const CURRENT_HOST = hostname().toLowerCase();
const APPROVED_TARGET = "acceptance-node-01";
const COLLECTED_AT = "2026-11-26T04:00:00.000Z";

type Row = { id: string; status: string; reason: string; evidence: string | null };
type Summary = {
  overall: string;
  currentHost: string;
  staleHostCount: number;
  staleHostIds: string[];
  counts: Record<string, number>;
  matrix: Row[];
  evidenceValidation: { approvedTargetHosts: string[] };
};

type E2eCase = {
  host: string;
  state: string;
  finalContent: string | null;
  declared?: string | null;
  failureReason?: string;
};

function runSummary(e2e: E2eCase, approvedHosts: string[]): Summary {
  const dir = mkdtempSync(path.join(tmpdir(), "a-gate-predicates-"));
  const write = (name: string, value: unknown): void =>
    writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
  // Every non-optional evidence profile must exist, otherwise the summary throws before it can
  // judge anything. Empty matrices keep this file about the predicate under review, and the
  // current-candidate static probe stays mandatory on purpose: without it the matrix would fall
  // back to a historical remote PASS, which is the exact confusion being removed.
  for (const [name, host, simulated] of [
    ["static-acceptance.json", CURRENT_HOST, false],
    ["static-acceptance-remote.json", APPROVED_TARGET, false],
    ["control-acceptance-remote.json", CURRENT_HOST, true],
  ] as const) {
    writeFileSync(path.join(dir, name), `${JSON.stringify({
      schemaVersion: "0.1", collectedAt: COLLECTED_AT, host, simulated, matrix: [],
    }, null, 2)}\n`);
  }
  const osEvidence = {
    schemaVersion: "0.1", collectedAt: COLLECTED_AT, host: APPROVED_TARGET,
    simulated: false, evidenceKind: "production_os_probe", matrix: [],
  };
  const osText = `${JSON.stringify(osEvidence, null, 2)}\n`;
  writeFileSync(path.join(dir, "os-acceptance.json"), osText);
  writeFileSync(path.join(dir, "os-acceptance.json.sha256"),
    `${createHash("sha256").update(osText).digest("hex")}  os-acceptance.json\n`);
  write("demo-e2e-result.json", {
    schemaVersion: "0.1",
    collectedAt: COLLECTED_AT,
    host: e2e.host,
    simulated: false,
    runId: "test-run",
    finalContent: e2e.finalContent,
    ...(e2e.declared === undefined || e2e.declared === null ? {} : { expectedContent: e2e.declared }),
    detail: { ticket: { state: e2e.state, ...(e2e.failureReason ? { failureReason: e2e.failureReason } : {}) } },
  });

  const result = spawnSync(process.execPath, [summaryScript], {
    encoding: "utf8",
    env: {
      ...process.env,
      PI_SUPERAGENT_ACCEPTANCE_DIR: dir,
      PI_SUPERAGENT_TARGET_HOSTS: approvedHosts.join(","),
    },
  });
  assert.equal(result.status, 0, `acceptance-summary failed: ${result.stderr}`);
  return JSON.parse(readFileSync(path.join(dir, "acceptance-matrix.json"), "utf8")) as Summary;
}

function row(summary: Summary, id: string): Row {
  const found = summary.matrix.find((candidate) => candidate.id === id);
  assert.ok(found, `${id} missing from the matrix`);
  return found;
}

describe("re-anchored A39 content binding", () => {
  it("grades a delivery against the expectation the run recorded itself", () => {
    const summary = runSummary({
      host: CURRENT_HOST, state: "DELIVERED",
      finalContent: "sentinel-delivery-text", declared: "sentinel-delivery-text",
    }, [CURRENT_HOST]);
    const a39 = row(summary, "A39");
    assert.equal(a39.status, "PASS");
    assert.match(a39.reason, /binding: run-declared/);
  });

  it("refuses delivered content that matches the old literal but not the declared expectation", () => {
    // This is the anti-laundering case: the previous gate passed any run whose output happened to
    // be "hello-superagent", so a different fixture could never be graded at all. Anchoring on the
    // run's own expectation must not turn the row into a rubber stamp.
    const summary = runSummary({
      host: CURRENT_HOST, state: "DELIVERED",
      finalContent: "hello-superagent", declared: "sentinel-delivery-text",
    }, [CURRENT_HOST]);
    assert.equal(row(summary, "A39").status, "FAIL");
  });

  it("keeps the literal only for artifacts that predate self-binding, and labels them", () => {
    const summary = runSummary({
      host: CURRENT_HOST, state: "DELIVERED", finalContent: "hello-superagent", declared: null,
    }, [CURRENT_HOST]);
    const a39 = row(summary, "A39");
    assert.equal(a39.status, "PASS");
    assert.match(a39.reason, /binding: legacy-literal/);
  });

  it("still requires a terminal DELIVERED state", () => {
    const summary = runSummary({
      host: CURRENT_HOST, state: "PARTIAL",
      finalContent: "sentinel-delivery-text", declared: "sentinel-delivery-text",
    }, [CURRENT_HOST]);
    assert.equal(row(summary, "A39").status, "FAIL");
  });

  it("refuses an empty final content instead of treating it as delivered", () => {
    const summary = runSummary({ host: CURRENT_HOST, state: "DELIVERED", finalContent: "" }, [CURRENT_HOST]);
    assert.equal(row(summary, "A39").status, "FAIL");
  });
});

describe("approved target hosts and candidate freshness", () => {
  it("accepts an approved host that is not the built-in default", () => {
    const summary = runSummary({
      host: "linux-acceptance-01", state: "DELIVERED",
      finalContent: "sentinel-delivery-text", declared: "sentinel-delivery-text",
    }, [CURRENT_HOST, "linux-acceptance-01"]);
    assert.equal(row(summary, "A39").status, "PASS");
    assert.deepEqual(summary.evidenceValidation.approvedTargetHosts,
      [CURRENT_HOST, "linux-acceptance-01"]);
  });

  it("fails an E2E whose host was never approved", () => {
    const summary = runSummary({
      host: "unapproved-host", state: "DELIVERED",
      finalContent: "sentinel-delivery-text", declared: "sentinel-delivery-text",
    }, [CURRENT_HOST, "linux-acceptance-01"]);
    const a39 = row(summary, "A39");
    assert.equal(a39.status, "FAIL");
    assert.match(a39.reason, /not an approved target host/);
  });

  it("counts approved-but-foreign production rows as stale so Overall cannot be PASS", () => {
    const summary = runSummary({
      host: APPROVED_TARGET, state: "DELIVERED",
      finalContent: "sentinel-delivery-text", declared: "sentinel-delivery-text",
    }, [CURRENT_HOST, APPROVED_TARGET]);
    assert.equal(row(summary, "A39").status, "PASS");
    assert.equal(summary.currentHost, CURRENT_HOST);
    assert.equal(summary.staleHostCount, 1);
    assert.deepEqual(summary.staleHostIds, ["A39"]);
    assert.notEqual(summary.overall, "PASS");
  });

  it("does not count a row collected on this host as stale", () => {
    const summary = runSummary({
      host: CURRENT_HOST, state: "DELIVERED",
      finalContent: "sentinel-delivery-text", declared: "sentinel-delivery-text",
    }, [CURRENT_HOST]);
    assert.equal(summary.staleHostCount, 0);
    assert.deepEqual(summary.staleHostIds, []);
  });
});
