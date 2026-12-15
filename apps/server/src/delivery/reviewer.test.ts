import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sha256, type CheckRun, type ReviewerReport, type SourceEvent, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import { Store } from "../store/store.js";
import { executionEvidenceForPrompt, parseReviewerReport, validateReviewerReport } from "./reviewer.js";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "superagent-review-"));
  const store = new Store(join(directory, "control.db"));
  const event: SourceEvent = { id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement and verify a scoped feature", metadata: {} };
  const ticket = store.receiveEvent(event);
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: "demo", goal: "Implement and verify a scoped feature", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [{ id: "test", label: "Test", executable: "node", args: ["--test"], timeoutMs: 30000 }],
    acceptance: [{ id: "A1", text: "Tests pass", required: true }], baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const logPath = join(directory, "check.log");
  writeFileSync(logPath, "raw NOT_RUN fixture");
  const run: CheckRun = { id: randomUUID(), ticketId: ticket.id, assignmentId: randomUUID(), finalHead: "b".repeat(40), finalTree: "c".repeat(40), commandId: "test", status: "NOT_RUN", exitCode: null, logPath, logSha256: sha256("raw NOT_RUN fixture"), startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  store.db.prepare("INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?,?,?,?,?,?)").run(randomUUID(), ticket.id, "x", randomUUID(), "{}", new Date().toISOString());
  store.db.prepare("INSERT INTO assignments(id, ticket_id, mandate_id, lease_generation, state, created_at, updated_at) SELECT ?, ticket_id, id, 1, 'REVIEWING', ?, ? FROM mandates WHERE ticket_id=?").run(run.assignmentId, run.startedAt, run.endedAt, ticket.id);
  store.recordCheckRun(run);
  store.recordEvidence({ id: randomUUID(), ticketId: ticket.id, kind: "verification_log", path: logPath, sha256: run.logSha256, finalHead: run.finalHead, finalTree: run.finalTree, checkRunId: run.id, valid: true, createdAt: run.endedAt });
  const report: ReviewerReport = { schemaVersion: "0.1", ticketId: ticket.id, finalHead: run.finalHead, finalTree: run.finalTree, checkRunIds: [run.id], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "False claim" }], issues: [] };
  return { store, contract, run, report, logPath };
}

describe("control-plane review validation", () => {
  it("rejects a Reviewer PASS when raw execution is NOT_RUN", () => {
    const { store, contract, run, report } = fixture();
    const result = validateReviewerReport({ store, contract, report, finalHead: run.finalHead, finalTree: run.finalTree });
    assert.equal(result.delivered, false);
    assert.match(result.reasons.join(" "), /not PASS/);
    store.close();
  });
  it("rejects modified raw evidence even when the report claims PASS", () => {
    const { store, contract, run, report, logPath } = fixture();
    store.db.prepare("UPDATE check_runs SET status='PASS', exit_code=0 WHERE id=?").run(run.id);
    writeFileSync(logPath, "modified after evidence");
    const result = validateReviewerReport({ store, contract, report, finalHead: run.finalHead, finalTree: run.finalTree });
    assert.equal(result.delivered, false);
    store.close();
  });

  it("salvages a Reviewer report that echoes prompt material as extra root keys", () => {
    const { store, report } = fixture();
    const echoed = JSON.stringify({
      ...report,
      executionEvidence: { agentNodes: [], backgroundJobs: [], controlEvents: [] },
      backgroundJobs: [],
      delegatedAgents: [],
    });
    const audit = { strippedKeys: [] as string[] };
    const parsed = parseReviewerReport(echoed, audit);
    assert.deepEqual(parsed, report);
    assert.deepEqual([...audit.strippedKeys].sort(), ["backgroundJobs", "delegatedAgents", "executionEvidence"]);
    store.close();
  });

  it("still rejects structural Reviewer errors even when echoed keys are present", () => {
    const { store, report } = fixture();
    const badEnum = JSON.stringify({ ...report, overall: "MAYBE", executionEvidence: {} });
    assert.throws(() => parseReviewerReport(badEnum));
    const missingBinding = JSON.stringify({ ...report, finalHead: undefined, backgroundJobs: [] });
    assert.throws(() => parseReviewerReport(missingBinding));
    const badAcceptance = JSON.stringify({
      ...report,
      acceptance: [{ id: "A1", status: "MAYBE", reason: "x" }],
      delegatedAgents: [],
    });
    assert.throws(() => parseReviewerReport(badAcceptance));
    store.close();
  });

  // CARD-REVIEWER-JSON: a real run returned a complete, correct report whose final closing brace was
  // missing. Appending delimiters must rescue exactly that shape and nothing looser.
  it("closes a truncated report whose content is complete and records what it appended", () => {
    const { store, report } = fixture();
    const complete = JSON.stringify(report);
    const audit = { strippedKeys: [] as string[], closedDelimiters: [] as string[] };
    assert.deepEqual(parseReviewerReport(complete.slice(0, -1), audit), report);
    assert.deepEqual(audit.closedDelimiters, ["}"]);
    assert.deepEqual(audit.strippedKeys, []);
    store.close();
  });

  it("closes nested truncation only when every delimiter still balances", () => {
    const { store, report } = fixture();
    const withIssues = { ...report, issues: [{ severity: "low" as const, detail: "style only" }] };
    const text = JSON.stringify(withIssues);
    for (const cut of [1, 2, 3]) {
      const audit = { strippedKeys: [] as string[], closedDelimiters: [] as string[] };
      assert.deepEqual(parseReviewerReport(text.slice(0, -cut), audit), withIssues);
      assert.equal(audit.closedDelimiters?.[0]?.length, cut);
    }
    store.close();
  });

  it("refuses to repair a truncated string, a dangling comma or a missing value", () => {
    const { store, report } = fixture();
    const text = JSON.stringify(report);
    // Unterminated string: appending a brace would fabricate string content.
    const midString = text.slice(0, text.indexOf('"False claim"') + 6);
    assert.throws(() => parseReviewerReport(midString));
    // Dangling comma and dangling colon mean a value is absent, not a delimiter.
    assert.throws(() => parseReviewerReport(`${text.slice(0, -1)},`));
    assert.throws(() => parseReviewerReport(`${text.slice(0, text.indexOf('"overall"'))}"overall":`));
    store.close();
  });

  it("still refuses a closed report that fails the strict schema or the evidence binding", () => {
    const { store, contract, run, report } = fixture();
    const badEnum = JSON.stringify({ ...report, overall: "MAYBE" });
    assert.throws(() => parseReviewerReport(badEnum.slice(0, -1)));
    const extraKey = JSON.stringify({ ...report, invented: true });
    const salvageAudit = { strippedKeys: [] as string[], closedDelimiters: [] as string[] };
    // Closing delimiters must not bypass the strict schema: the extra key is still only removed by
    // the existing echo-salvage path, and both repairs are recorded separately.
    assert.deepEqual(parseReviewerReport(extraKey.slice(0, -1), salvageAudit), report);
    assert.deepEqual(salvageAudit.closedDelimiters, ["}"]);
    assert.deepEqual(salvageAudit.strippedKeys, ["invented"]);
    // A repaired report is still subject to the same validation: raw execution here is NOT_RUN.
    const audit = { strippedKeys: [] as string[], closedDelimiters: [] as string[] };
    const repaired = parseReviewerReport(JSON.stringify(report).slice(0, -1), audit);
    const verdict = validateReviewerReport({ store, contract, report: repaired, finalHead: run.finalHead, finalTree: run.finalTree });
    assert.equal(verdict.delivered, false);
    assert.match(verdict.reasons.join(" "), /not PASS/);
    store.close();
  });

  it("leaves mismatched delimiters and clean JSON untouched by the repair path", () => {
    const { store, report } = fixture();
    const text = JSON.stringify(report);
    assert.throws(() => parseReviewerReport(text.slice(0, -1) + "]"));
    const audit = { strippedKeys: [] as string[], closedDelimiters: [] as string[] };
    assert.deepEqual(parseReviewerReport(text, audit), report);
    assert.deepEqual(audit.closedDelimiters, []);
    store.close();
  });

  it("provides delegated Agent, background Job, and driver evidence without unrelated events", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-review-execution-"));
    const logPath = join(directory, "job.log");
    writeFileSync(logPath, "background job raw output\n");
    const driverEvent = { seq: 1, type: "acceptance_driver_check", data: { checkId: "S30-JOB-COMPLETE", status: "PASS" } };
    const store = {
      listAgentNodes: () => [{ id: "agent-1", state: "COMPLETED", report: { changedFiles: [] } }],
      listBackgroundJobs: () => [{ id: "job-1", commandId: "job-complete", state: "COMPLETED", logPath }],
      listEvents: () => [driverEvent, { seq: 2, type: "approved" }],
    } as unknown as Store;

    const evidence = executionEvidenceForPrompt(store, "T-1") as {
      agentNodes: unknown[];
      backgroundJobs: Array<{ rawLog: string; rawLogTruncated: boolean }>;
      controlEvents: unknown[];
    };

    assert.equal(evidence.agentNodes.length, 1);
    assert.equal(evidence.backgroundJobs[0]!.rawLog, "background job raw output\n");
    assert.equal(evidence.backgroundJobs[0]!.rawLogTruncated, false);
    assert.deepEqual(evidence.controlEvents, [driverEvent]);
  });
});
