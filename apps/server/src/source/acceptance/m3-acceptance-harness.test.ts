import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceInboxEvent } from "@superagent/contracts";
import { describe, it } from "vitest";
import { Store } from "../../store/store.js";
import {
  GATE_REQUIRED_INPUTS,
  M3_GATES,
  bindDeliveredTicketToIssue,
  decideOutcome,
  proveEventTypes,
  redeliveryVerdict,
  resolveGateInputs,
  runM3Gate,
  type CapabilityReport,
  type M3Gate,
  type RunResult,
} from "./m3-acceptance-harness.js";

const harnessSource = readFileSync(
  path.resolve(fileURLToPath(new URL(".", import.meta.url)), "m3-acceptance-harness.ts"), "utf8");
const outputDir = mkdtempSync(path.join(tmpdir(), "m3-harness-evidence-"));

function capabilities(overrides: Partial<CapabilityReport> = {}): CapabilityReport {
  const base: CapabilityReport = {
    transport: "github-api",
    apiOrigin: "https://api.github.com",
    approvedApiOrigin: "https://api.github.com",
    apiOriginApproved: true,
    productionApiOrigin: true,
    faultInjection: "client-side-only",
    semanticEvaluator: "model:source-router",
    realRequestsDispatched: 12,
    realResponsesReceived: 12,
    realWritesObserved: 0,
    fixtureRequests: 0,
    fixtureWrites: 0,
    semanticCompletions: 3,
    semanticFailures: 0,
    modelAuditRows: { total: 3, nonSimulated: 3, succeeded: 3 },
    realExternalSourceExecuted: true,
    realSemanticEvaluationExecuted: true,
    responseLossCapability: true,
    humanApprovalObserved: true,
  };
  return Object.assign(base, overrides);
}

function liveEvent(id: string, kind: "issue" | "pullRequest" | "review" | "checkRun"): SourceInboxEvent {
  const shape = {
    issue: { eventType: "issue.updated", externalThreadKey: "issue:11", metadata: { issueNumber: 11 } },
    pullRequest: { eventType: "pull_request.updated", externalThreadKey: "pull_request:12", metadata: { pullRequestNumber: 12 } },
    review: { eventType: "pull_request.review.changes_requested", externalThreadKey: "pull_request:12", metadata: { pullRequestNumber: 12 } },
    checkRun: { eventType: "check_run.failure", externalThreadKey: "pull_request:12", metadata: { pullRequestNumber: 12 } },
  }[kind];
  return {
    id, sourceKind: "github", sourceInstanceId: "acceptance-org/m3-test", externalEventId: `event:${id}`,
    externalThreadKey: shape.externalThreadKey, eventType: shape.eventType, dedupKey: `dedup:${id}`,
    receivedAt: "2026-11-25T00:00:00.000Z", actor: { id: "1", displayName: "reporter" },
    title: "live event", body: "live body", repositoryHint: "acceptance-org/m3-test",
    metadata: shape.metadata, payloadDigest: "a".repeat(64),
  };
}

describe("M3 gate outcome rules", () => {
  it("never lets a deterministic evaluator satisfy S41 or S42, even over a real transport", () => {
    for (const gate of ["S41", "S42"] as const) {
      const outcome = decideOutcome({
        gate,
        phase: "prepare",
        capabilities: capabilities({ semanticEvaluator: "deterministic-fixture", realSemanticEvaluationExecuted: false }),
        failureReason: null,
        notRunReason: null,
      });
      assert.equal(outcome.status, "NOT_RUN", gate);
      assert.equal(outcome.simulated, true, `${gate} must never report simulated=false with a fixture evaluator`);
      assert.match(outcome.notRunReason ?? "", /Router model/i, gate);
    }
  });

  it("requires an observed real request/response pair before claiming real execution", () => {
    const outcome = decideOutcome({
      gate: "S39",
      phase: "prepare",
      capabilities: capabilities({ realResponsesReceived: 0, realExternalSourceExecuted: false }),
      failureReason: null,
      notRunReason: null,
    });
    assert.equal(outcome.status, "NOT_RUN");
    assert.equal(outcome.simulated, true);
    assert.match(outcome.notRunReason ?? "", /No real GitHub request\/response pair/i);
  });

  it("rejects a stand-in API origin as real evidence", () => {
    const outcome = decideOutcome({
      gate: "S39",
      phase: "prepare",
      capabilities: capabilities({
        apiOrigin: "http://127.0.0.1:9",
        apiOriginApproved: false,
      }),
      failureReason: null,
      notRunReason: null,
    });
    assert.equal(outcome.status, "NOT_RUN");
    assert.match(outcome.notRunReason ?? "", /stand-in server/i);
  });

  it("keeps S48 NOT_RUN without a transport that can lose a response after the write landed", () => {
    const outcome = decideOutcome({
      gate: "S48",
      phase: "resume",
      capabilities: capabilities({ responseLossCapability: false }),
      failureReason: null,
      notRunReason: null,
    });
    assert.equal(outcome.status, "NOT_RUN");
    assert.match(outcome.notRunReason ?? "", /lose the response/i);
  });

  it("splits prepare and resume for write gates so the script can never self-approve", () => {
    const prepared = decideOutcome({
      gate: "S43", phase: "prepare", capabilities: capabilities(), failureReason: null, notRunReason: null,
    });
    assert.equal(prepared.status, "NOT_RUN");
    assert.match(prepared.notRunReason ?? "", /prepared, not executed/i);

    const resumedUnapproved = decideOutcome({
      gate: "S43",
      phase: "resume",
      capabilities: capabilities({ humanApprovalObserved: false }),
      failureReason: null,
      notRunReason: null,
    });
    assert.equal(resumedUnapproved.status, "NOT_RUN");
    assert.match(resumedUnapproved.notRunReason ?? "", /human approval/i);

    const resumed = decideOutcome({
      gate: "S43", phase: "resume", capabilities: capabilities(), failureReason: null, notRunReason: null,
    });
    assert.equal(resumed.status, "PASS");
    assert.equal(resumed.simulated, false);
  });

  it("reports FAIL over NOT_RUN when an assertion breaks", () => {
    const outcome = decideOutcome({
      gate: "S39", phase: "prepare", capabilities: capabilities(), failureReason: "broken", notRunReason: "later",
    });
    assert.equal(outcome.status, "FAIL");
  });

  it("keeps a loopback or private stand-in origin from ever producing a real PASS", () => {
    for (const origin of ["http://127.0.0.1:4317", "https://10.20.30.12", "https://github-fixture.invalid"]) {
      const outcome = decideOutcome({
        gate: "S39",
        phase: "prepare",
        capabilities: capabilities({ apiOrigin: origin, approvedApiOrigin: origin, apiOriginApproved: true, productionApiOrigin: false }),
        failureReason: null,
        notRunReason: null,
      });
      assert.equal(outcome.status, "NOT_RUN", origin);
      assert.match(outcome.notRunReason ?? "", /public HTTPS API host/i, origin);
    }
  });
});

describe("M3 S39 four-family coverage", () => {
  it("needs all four families received, deduplicated and attributed", () => {
    const events = [
      liveEvent("i1", "issue"),
      liveEvent("p1", "pullRequest"),
      liveEvent("r1", "review"),
      liveEvent("c1", "checkRun"),
    ];
    const coverage = proveEventTypes(events, "acceptance-org/m3-test", {
      received: 4, duplicate: 4, newEventIds: [], redelivered: 4, redeliveryDuplicates: 4,
    });
    assert.deepEqual(coverage.missingKinds, []);
    assert.equal(coverage.complete, true);
    assert.deepEqual(coverage.proofs.map((proof) => proof.kind), ["issue", "pullRequest", "review", "checkRun"]);
    assert.ok(coverage.proofs.every((proof) => proof.received === 1 && proof.deduped && proof.threadAttributionOk));
  });

  // This is the case the operator approved retiring. A quiet repository used to be enough to credit dedupe, so a
  // gate that "passed" had never re-delivered a single event. Under the new rule it must not pass.
  it("no longer credits dedupe when the repository merely stayed quiet", () => {
    const events = [
      liveEvent("i1", "issue"),
      liveEvent("p1", "pullRequest"),
      liveEvent("r1", "review"),
      liveEvent("c1", "checkRun"),
    ];
    const silent = proveEventTypes(events, "acceptance-org/m3-test", {
      received: 0, duplicate: 0, newEventIds: [], redelivered: 0, redeliveryDuplicates: 0,
    });
    assert.equal(silent.complete, false, "a silent replay proves nothing about deduplication");
    assert.ok(silent.proofs.every((proof) => proof.deduped === false),
      JSON.stringify(silent.proofs.map((proof) => [proof.kind, proof.deduped])));
  });

  it("rejects a re-delivery that stored anything new", () => {
    const events = [
      liveEvent("i1", "issue"),
      liveEvent("p1", "pullRequest"),
      liveEvent("r1", "review"),
      liveEvent("c1", "checkRun"),
    ];
    const leaked = proveEventTypes(events, "acceptance-org/m3-test", {
      received: 4, duplicate: 3, newEventIds: ["dup-row"], redelivered: 4, redeliveryDuplicates: 3,
    });
    assert.equal(leaked.complete, false, "re-delivery that stores a new row is a dedup failure");
  });

  it("names every missing family instead of passing on a partial stream", () => {
    const partial = proveEventTypes([liveEvent("i1", "issue")], "acceptance-org/m3-test",
      { received: 1, duplicate: 1, newEventIds: [], redelivered: 1, redeliveryDuplicates: 1 });
    assert.deepEqual(partial.missingKinds, ["pullRequest", "review", "checkRun"]);
    assert.equal(partial.complete, false);

    const stillReplaying = proveEventTypes(
      [liveEvent("i1", "issue"), liveEvent("p1", "pullRequest"), liveEvent("r1", "review"), liveEvent("c1", "checkRun")],
      "acceptance-org/m3-test",
      { received: 1, duplicate: 3, newEventIds: ["x"], redelivered: 4, redeliveryDuplicates: 3 },
    );
    assert.equal(stillReplaying.complete, false, "a replay that ingests anything is not deduplicated");
  });

  it("refuses attribution when review events land outside their Pull Request thread", () => {
    const orphaned = [
      liveEvent("i1", "issue"),
      liveEvent("p1", "pullRequest"),
      { ...liveEvent("r1", "review"), externalThreadKey: "issue:999" },
      liveEvent("c1", "checkRun"),
    ];
    const coverage = proveEventTypes(orphaned, "acceptance-org/m3-test", {
      received: 4, duplicate: 4, newEventIds: [], redelivered: 4, redeliveryDuplicates: 4,
    });
    assert.equal(coverage.complete, false);
    assert.equal(coverage.proofs.find((proof) => proof.kind === "review")?.threadAttributionOk, false);
  });
});

describe("M3 S39 re-delivery verdict", () => {
  // Exactly the shape the live run produced on 2026-11-30: five events came back, all five were duplicates,
  // the forced poll stored nothing, and one row in the inbox arrived earlier, during the quiet replay.
  it("does not charge a row that arrived before the forced poll", () => {
    const verdict = redeliveryVerdict({
      baselineIds: ["i1", "p1", "r1", "r2", "c1", "newcheck"],
      afterIds: ["i1", "p1", "r1", "r2", "c1", "newcheck"],
      fetched: 5, duplicates: 5, newlyStored: 0,
    });
    assert.deepEqual(verdict, { newRows: 0, ok: true });
  });

  it("charges a row the forced poll stored itself", () => {
    const verdict = redeliveryVerdict({
      baselineIds: ["i1", "p1"],
      afterIds: ["i1", "p1", "duplicate-row"],
      fetched: 3, duplicates: 2, newlyStored: 1,
    });
    assert.equal(verdict.ok, false, "a re-delivery that stores a row is a dedup failure");
    assert.equal(verdict.newRows, 1);
  });

  it("refuses to credit dedupe when part of the re-delivery was treated as new", () => {
    const verdict = redeliveryVerdict({
      baselineIds: ["i1", "p1", "r1"],
      afterIds: ["i1", "p1", "r1"],
      fetched: 3, duplicates: 2, newlyStored: 0,
    });
    assert.equal(verdict.ok, false, "duplicates must account for everything the source handed back");
  });

  it("refuses an empty re-delivery", () => {
    const verdict = redeliveryVerdict({
      baselineIds: ["i1"], afterIds: ["i1"], fetched: 0, duplicates: 0, newlyStored: 0,
    });
    assert.equal(verdict.ok, false, "nothing came back, so nothing was proven");
  });
});

describe("M3 acceptance harness rehearsal", () => {
  it("runs every gate with all assertions passing, while every gate stays NOT_RUN", async () => {
    const results: Array<{ gate: M3Gate; outcome: RunResult }> = [];
    for (const gate of M3_GATES) {
      results.push({
        gate,
        outcome: await runM3Gate(gate, [], {
          PI_SUPERAGENT_M3_LOCAL_FIXTURE: "1",
          PI_SUPERAGENT_EVIDENCE_DIR: outputDir,
        } as NodeJS.ProcessEnv, process.cwd()),
      });
    }
    for (const { gate, outcome } of results) {
      const failed = outcome.report.checks.filter((check) => !check.passed);
      assert.deepEqual(failed, [], `${gate} rehearsal must pass every assertion`);
      assert.ok(outcome.report.checks.length >= 8, `${gate} only ran ${outcome.report.checks.length} assertions`);
      assert.equal(outcome.report.status, "NOT_RUN", gate);
      assert.equal(outcome.report.simulated, true, gate);
      assert.equal(outcome.report.executionMode, "fixture-rehearsal", gate);
      assert.equal(outcome.report.capabilities.transport, "fixture", gate);
      assert.equal(outcome.report.capabilities.apiOriginApproved, false, gate);
      assert.equal(outcome.report.capabilities.realExternalSourceExecuted, false, gate);
      assert.equal(outcome.report.capabilities.realSemanticEvaluationExecuted, false, gate);
      assert.equal(outcome.report.capabilities.semanticEvaluator, "deterministic-fixture", gate);
      assert.equal(outcome.exitCode, 0, gate);
      assert.ok(existsSync(outcome.evidencePath), gate);
      assert.ok(outcome.runDir.endsWith(path.join("runs", outcome.report.runId)), gate);
      assert.match(outcome.sha256, /^[a-f0-9]{64}$/, gate);
      assert.equal(outcome.report.candidate.commands.length, 1, gate);
      assert.equal(outcome.report.candidate.commands[0]?.argv.includes(gate.toLowerCase()), true, gate);
      assert.ok(outcome.report.candidate.before.capturedAt <= outcome.report.completedAt, gate);
      assert.equal(typeof outcome.report.candidate.before.dirty, "boolean", gate);

      // Sealed evidence must never publish a machine identity or a credential value.
      const bytes = readFileSync(outcome.evidencePath, "utf8");
      assert.ok(!bytes.includes(tmpdir()), `${gate} evidence must not embed a temp home path`);
      assert.ok(!bytes.includes(process.env.USERPROFILE ?? "\u0000"), `${gate} evidence must not embed the user profile`);
      assert.ok(!bytes.includes(process.env.USERNAME ?? "\u0000"), `${gate} evidence must not embed the user name`);
      assert.ok(!/[A-Za-z]:[\\/]{1,2}(Users|ProgramData)/i.test(bytes), `${gate} evidence must not contain an absolute profile path`);
      assert.ok(!/"rootDir":/.test(bytes), `${gate} must not publish the repository root path`);
      assert.ok(!bytes.includes(process.cwd()), `${gate} evidence must not contain the absolute working directory`);
      assert.ok(!bytes.includes("M3_STUB_TOKEN"), `${gate} evidence must not name a token value`);
      assert.equal(outcome.report.candidate.rootDirLabel, path.basename(process.cwd()), gate);
      assert.ok(!("rootDir" in (outcome.report.candidate as unknown as Record<string, unknown>)),
        "the absolute repository path must stay out of sealed evidence");
    }
    const s48 = results.find((item) => item.gate === "S48")!.outcome.report;
    assert.equal(s48.capabilities.faultInjection, "fixture-response-loss");
    assert.equal(s48.capabilities.responseLossCapability, true);
    assert.ok(Object.keys(s48.summary).includes("followUpAutoPass"), "S48 must exercise the production follow-up path");
    const s43 = results.find((item) => item.gate === "S43")!.outcome.report;
    assert.equal(s43.pendingApproval, null, "a fixture run executes inline and records no pending approval");
  });

  it("seals evidence per run and refuses to reuse a runId", async () => {
    const env = {
      PI_SUPERAGENT_M3_LOCAL_FIXTURE: "1",
      PI_SUPERAGENT_EVIDENCE_DIR: outputDir,
      PI_SUPERAGENT_M3_RUN_ID: "20261125T000000Z-cafeb0ba",
    } as NodeJS.ProcessEnv;
    const first = await runM3Gate("S39", [], env, process.cwd());
    assert.equal(first.report.runId, "20261125T000000Z-cafeb0ba");
    await assert.rejects(() => runM3Gate("S39", [], env, process.cwd()), /already exists/i);
  });

  it("seals the real exit code and both dirty snapshots into the report", async () => {
    const env = {
      PI_SUPERAGENT_M3_LOCAL_FIXTURE: "1",
      PI_SUPERAGENT_EVIDENCE_DIR: outputDir,
    } as NodeJS.ProcessEnv;
    const plain = await runM3Gate("S39", [], env, process.cwd());
    assert.equal(plain.report.candidate.commands[0]?.exitCode, 0);
    assert.equal(plain.report.candidate.before.gitAvailable, true);
    assert.match(plain.report.candidate.before.commit ?? "", /^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
    assert.match(plain.report.candidate.before.tree ?? "", /^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
    assert.equal(typeof plain.report.candidate.after.dirty, "boolean");
    assert.ok(Date.parse(plain.report.candidate.after.capturedAt) >= Date.parse(plain.report.candidate.before.capturedAt),
      "the after snapshot must be taken at or after the before snapshot");
    assert.equal(existsSync(path.join(plain.runDir, "s39-commands.json")), true);

    const strict = await runM3Gate("S39", ["--require-pass"], env, process.cwd());
    assert.equal(strict.report.candidate.commands[0]?.exitCode, 1,
      "a NOT_RUN gate under --require-pass must record the failing exit code it returned");
    assert.equal(strict.exitCode, 1);
    // Sealed bytes match the published digest, and nothing was rewritten.
    const sealed = readFileSync(strict.evidencePath, "utf8");
    const { createHash } = await import("node:crypto");
    assert.equal(createHash("sha256").update(sealed).digest("hex"), strict.sha256);
  });

  it("lists the approved root among the inputs a real run still needs", async () => {
    const empty = { PI_SUPERAGENT_EVIDENCE_DIR: outputDir } as NodeJS.ProcessEnv;
    const resolved = resolveGateInputs("S39", empty, process.cwd());
    assert.equal(resolved.mode, "absent");
    assert.ok(resolved.missing.includes("PI_SUPERAGENT_M3_APPROVED_ROOT"), resolved.missing.join(" "));
    assert.ok(resolved.missing.includes("PI_SUPERAGENT_M3_HOME"));

    const outcome = await runM3Gate("S39", [], empty, process.cwd());
    assert.equal(outcome.report.status, "NOT_RUN");
    assert.equal(outcome.report.simulated, true);
    assert.equal(outcome.exitCode, 0);
    assert.ok(outcome.report.missingInputs.length >= 4);
    assert.ok(outcome.report.notRunReason?.includes("PI_SUPERAGENT_M3_APPROVED_ROOT"));

    const strict = await runM3Gate("S39", ["--require-pass"], empty, process.cwd());
    assert.equal(strict.exitCode, 1);
  });

  it("rejects an existing non-empty acceptance database before touching it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "m3-harness-existing-db-"));
    const db = path.join(home, "control.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(db);
    raw.exec("CREATE TABLE feature_flags(name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at TEXT NOT NULL)");
    raw.prepare("INSERT INTO feature_flags(name, enabled, updated_at) VALUES ('externalSources', 0, 'now')").run();
    raw.close();
    const before = readFileSync(db);

    const resolved = resolveGateInputs("S43", {
      PI_SUPERAGENT_M3_REPO: "acceptance-org/m3-test",
      PI_SUPERAGENT_M3_TOKEN_ENV: "M3_TOKEN",
      M3_TOKEN: "synthetic-token-never-printed",
      PI_SUPERAGENT_M3_HOME: home,
      PI_SUPERAGENT_M3_APPROVED_ROOT: home,
      PI_SUPERAGENT_M3_PROJECT_ID: "acceptance",
      PI_SUPERAGENT_M3_ISSUE_NUMBER: "7",
      PI_SUPERAGENT_M3_ALLOW_EXTERNAL_WRITES: "CONFIRM_GITHUB_WRITE",
    } as NodeJS.ProcessEnv, process.cwd());
    assert.equal(resolved.mode, "absent");
    assert.ok(resolved.missing.some((entry) => entry.includes("CONFIRM_ISOLATED_COPY")
      || entry.includes("will not enable it")), resolved.missing.join(" "));
    assert.deepEqual(readFileSync(db), before, "a rejected run must leave the database byte-identical");
    for (const gate of M3_GATES) {
      assert.ok(GATE_REQUIRED_INPUTS[gate].some((input) => input.env === "PI_SUPERAGENT_M3_APPROVED_ROOT"), gate);
    }
  });

  it("prepares write actions without executing them and resumes only after a human approval", async () => {
    const { createServer } = await import("node:http");
    const posts: string[] = [];
    const comments = new Map<number, { body: string; issue_url: string }>();
    const stub = createServer((request, response) => {
      const requestPath = String(request.url ?? "");
      if (request.method === "POST" && requestPath.endsWith("/comments")) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { body?: string };
          posts.push(payload.body ?? "");
          const id = comments.size + 1;
          comments.set(id, { body: payload.body ?? "", issue_url: `https://stub.invalid/repos/o/r/issues/7` });
          response.writeHead(201, { "content-type": "application/json" });
          response.end(JSON.stringify({
            id, body: payload.body ?? "", html_url: `https://stub.invalid/c/${id}`,
            issue_url: `https://stub.invalid/repos/o/r/issues/7`, created_at: new Date().toISOString(),
          }));
        });
        return;
      }
      const single = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(requestPath);
      if (request.method === "GET" && single) {
        const found = comments.get(Number(single[1]));
        response.writeHead(found ? 200 : 404, { "content-type": "application/json" });
        response.end(JSON.stringify(found
          ? { id: Number(single[1]), body: found.body, html_url: `https://stub.invalid/c/${single[1]}`, issue_url: found.issue_url }
          : { message: "not found" }));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "unexpected stub route" }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
    const address = stub.address();
    if (!address || typeof address === "string") throw new Error("the stub did not bind a port");
    const origin = `http://127.0.0.1:${address.port}`;

    const approvedRoot = mkdtempSync(path.join(tmpdir(), "m3-real-root-"));
    const home = path.join(approvedRoot, "home");
    mkdirSync(home, { recursive: true });
    const projectsFile = path.join(approvedRoot, "projects.yaml");
    writeFileSync(projectsFile, JSON.stringify({
      schemaVersion: "0.1",
      projects: [{
        id: "acceptance", name: "Acceptance", sourcePath: approvedRoot, policyVersion: "m3",
        allowedRoots: ["src"],
        commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
        activeMinutes: 30, repairRounds: 5, tokenLimit: 200_000,
      }],
    }));

    // Seed the delivered task that a real run would already have produced.
    const seeded = new Store(path.join(home, "control.db"));
    seeded.setFeatureFlag("externalSources", true);
    bindDeliveredTicketToIssue(seeded, { repository: "acceptance-org/m3-test", issueNumber: 7, projectId: "acceptance" });
    seeded.close();

    // One evidence root for both phases: resume has to find the prepare run's sealed artifact.
    const evidenceDir = mkdtempSync(path.join(tmpdir(), "m3-real-evidence-"));
    const realEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
      PI_SUPERAGENT_M3_REPO: "acceptance-org/m3-test",
      PI_SUPERAGENT_M3_TOKEN_ENV: "M3_STUB_TOKEN",
      M3_STUB_TOKEN: "synthetic-value-never-reported",
      PI_SUPERAGENT_M3_HOME: home,
      PI_SUPERAGENT_M3_APPROVED_ROOT: approvedRoot,
      PI_SUPERAGENT_M3_PROJECT_ID: "acceptance",
      PI_SUPERAGENT_M3_PROJECTS: projectsFile,
      PI_SUPERAGENT_M3_ALLOW_EXISTING_DB: "CONFIRM_ISOLATED_COPY",
      PI_SUPERAGENT_M3_API_BASE_URL: origin,
      PI_SUPERAGENT_M3_APPROVED_API_ORIGIN: origin,
      PI_SUPERAGENT_M3_ISSUE_NUMBER: "7",
      PI_SUPERAGENT_M3_ALLOW_EXTERNAL_WRITES: "CONFIRM_GITHUB_WRITE",
      PI_SUPERAGENT_EVIDENCE_DIR: evidenceDir,
      ...extra,
    }) as unknown as NodeJS.ProcessEnv;

    const prepared = await runM3Gate("S43", [], realEnv(), process.cwd());
    assert.equal(prepared.report.executionMode, "real", prepared.report.notRunReason ?? "");
    assert.equal(prepared.report.phase, "prepare");
    assert.equal(prepared.report.status, "NOT_RUN");
    assert.equal(posts.length, 0, "a prepare run must never write remotely");
    assert.equal(prepared.report.isolation.featureFlagsWritten, false,
      "an existing acceptance database must not have its Feature Flags rewritten");
    const pending = prepared.report.pendingApproval as {
      actions: Array<{ purpose: string; payloadDigest: string; targetDigest: string }>;
    };
    assert.equal(pending.actions.filter((action) => action.purpose === "ordered-delivery").length, 3);
    assert.equal(pending.actions.filter((action) => action.purpose === "cancellation-probe").length, 1);
    assert.ok(pending.actions.every((action) => /^[a-f0-9]{64}$/.test(action.payloadDigest)));
    assert.ok(pending.actions.every((action) => /^[a-f0-9]{64}$/.test(action.targetDigest)));
    assert.match(prepared.report.notRunReason ?? "", /human must approve/i);
    assert.match(prepared.report.summary.resumeCommand as string, /PI_SUPERAGENT_M3_RESUME_RUN_ID=/);
    assert.ok(!readFileSync(prepared.evidencePath, "utf8").includes("synthetic-value-never-reported"),
      "the token value must never reach evidence");
    const preparedText = readFileSync(prepared.evidencePath, "utf8");
    assert.ok(!preparedText.includes(tmpdir()), "an acceptance home under temp must be redacted, not published");
    assert.ok(!preparedText.includes(home), "the absolute acceptance home must not be published");
    assert.ok(!preparedText.includes(approvedRoot), "the absolute approved root must not be published");
    assert.match(prepared.report.isolation.resolvedHome, /^<path:/, "only the final directory name is published");
    assert.match(prepared.report.isolation.approvedRoot, /^<path:/);

    const humanStore = new Store(path.join(home, "control.db"));
    const awaiting = humanStore.listOutboxMessages(100).filter((message) => message.state === "PENDING");
    assert.equal(awaiting.length, 3, "the cancellation probe was already cancelled during prepare");
    const mandateHash = humanStore.listTasks()
      .map((task) => humanStore.getTask(task.id).approvalHash)
      .find((hash): hash is string => Boolean(hash));
    assert.ok(mandateHash, "the seeded delivered task carries the Mandate the approval must bind");
    for (const message of awaiting) {
      // Stands in for the human approving through the Panel/API, never the script.
      humanStore.approveOutboxMessage({
        id: message.id,
        payloadDigest: message.payloadDigest,
        approvalHash: mandateHash,
        approvedBy: "Human Reviewer",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    }
    humanStore.close();

    const resumed = await runM3Gate("S43", [], realEnv({ PI_SUPERAGENT_M3_RESUME_RUN_ID: prepared.report.runId }), process.cwd());
    assert.equal(resumed.report.phase, "resume");
    assert.equal(resumed.report.resumesRunId, prepared.report.runId);
    assert.equal(resumed.report.capabilities.humanApprovalObserved, true);
    assert.equal(posts.length, 3, "the resume run delivers exactly the three approved actions");
    assert.deepEqual(resumed.report.checks.filter((check) => !check.passed), [],
      JSON.stringify(resumed.report.checks.filter((check) => !check.passed)));
    // Mechanics proved; acceptance deliberately not claimed against a stand-in origin.
    assert.equal(resumed.report.status, "NOT_RUN");
    assert.match(resumed.report.notRunReason ?? "", /public HTTPS API host/i);
    assert.equal(resumed.report.capabilities.productionApiOrigin, false);
    await new Promise<void>((resolve) => { stub.close(); resolve(); });
  }, 120_000);

  it("keeps the fixture pre-condition helpers out of the scenario code", () => {
    // Follow-up ownership must come from the production routing path, and a real
    // prepare phase must never let this script approve the action under test.
    const start = harnessSource.indexOf("const scenarioS43");
    const end = harnessSource.indexOf("export const M3_SCENARIOS");
    assert.ok(start > 0 && end > start, "the write gate scenarios must exist");
    const writeScenarios = harnessSource.slice(start, end);
    assert.ok(!harnessSource.slice(harnessSource.indexOf("const scenarioS48"), end).includes("createFollowUpLink("),
      "scenarios must not fabricate Follow-up links directly");
    const prepareBranches = writeScenarios
      .split("if (ctx.phase === \"prepare\")")[1]
      ?.split("};")[0] ?? "";
    assert.ok(prepareBranches.length > 0, "S43/S44 must have a prepare phase branch");
    assert.ok(!prepareBranches.includes("fixtureApprove("), "a real prepare phase may not self-approve");
    assert.ok(!prepareBranches.includes("approveOutboxMessage("), "a real prepare phase may not approve directly");
    assert.ok(writeScenarios.includes("verifyHumanApproval(ctx"), "resume must verify a human approval");
    assert.ok(harnessSource.includes("approvedBy: \"Fixture Precondition Administrator\""),
      "fixture approvals must be identifiable so a real resume can refuse them");
    assert.ok(readdirSync(path.join(outputDir, "runs")).length >= M3_GATES.length);
  });
});
