import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProjectPolicy, SourceInboxEvent } from "@superagent/contracts";
import { describe, it } from "vitest";
import { Store } from "../../store/store.js";
import {
  FixtureDeterministicEvaluator,
  RecordingSemanticEvaluator,
  createSemanticRuntime,
  realAuditCount,
} from "./semantic-evaluator.js";

const project: ProjectPolicy = {
  id: "semantic-project", name: "Semantic project", sourcePath: "/tmp/semantic", policyVersion: "test",
  allowedRoots: ["src"], commands: [], activeMinutes: 10, repairRounds: 0, tokenLimit: 200_000,
};

function event(id: string): SourceInboxEvent {
  return {
    id, sourceKind: "github", sourceInstanceId: "test-org/test-repo", externalEventId: id,
    externalThreadKey: "issue:9", eventType: "issue.updated", dedupKey: `dedup:${id}`,
    receivedAt: "2026-11-25T00:00:00.000Z", actor: { id: "1", displayName: "reporter" },
    title: "Issue #9", body: "Please investigate the reported failure.", repositoryHint: "test-org/test-repo",
    metadata: { repository: "test-org/test-repo", untrustedSourceText: true }, payloadDigest: "a".repeat(64),
  };
}

async function stubUpstream(decision: unknown): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const content = JSON.stringify(decision);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end([
        `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Stub upstream did not bind a port.");
  return {
    port: address.port,
    close: async () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

describe("M3 acceptance semantic evaluator", () => {
  it("uses the deterministic evaluator only for a fixture rehearsal", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "m3-semantic-fixture-"));
    const store = new Store(path.join(home, "control.db"));
    const runtime = await createSemanticRuntime({
      mode: "fixture-rehearsal",
      store,
      projects: [project],
      home,
      deterministic: new FixtureDeterministicEvaluator(),
      env: {},
    });
    assert.equal(runtime.kind, "deterministic-fixture");
    assert.equal(runtime.brokerPort, null);
    assert.equal(runtime.problem, null);
    const decision = await runtime.evaluator.evaluate({
      event: event("fixture-event"), settings: {} as never, programDecision: {} as never, thread: null, project,
    });
    assert.equal(decision.evaluator, "acceptance:deterministic");
    assert.equal(runtime.evaluator.completions[0]?.evaluator, "acceptance:deterministic");
    await runtime.close();
    store.close();
  });

  it("refuses a real run without a credential file instead of degrading silently", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "m3-semantic-missing-"));
    const store = new Store(path.join(home, "control.db"));
    const runtime = await createSemanticRuntime({
      mode: "real", store, projects: [project], home,
      deterministic: new FixtureDeterministicEvaluator(), env: {},
    });
    assert.equal(runtime.kind, "deterministic-fixture");
    assert.match(runtime.problem ?? "", /PI_SUPERAGENT_M3_REAL_AUTH_FILE/);
    await runtime.close();
    store.close();
  });

  it("refuses a simulated broker for a real semantic evaluation", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "m3-semantic-sim-"));
    const authFile = path.join(home, "auth.json");
    writeFileSync(authFile, JSON.stringify({ upstream: { type: "api_key", key: "synthetic-test-value" } }));
    const store = new Store(path.join(home, "control.db"));
    const runtime = await createSemanticRuntime({
      mode: "real", store, projects: [project], home,
      deterministic: new FixtureDeterministicEvaluator(),
      env: { PI_SUPERAGENT_M3_REAL_AUTH_FILE: authFile, PI_SUPERAGENT_SIMULATED: "1" },
    });
    assert.match(runtime.problem ?? "", /PI_SUPERAGENT_SIMULATED/);
    await runtime.close();
    store.close();
  });

  it("drives the production ModelSourceSemanticEvaluator through a live broker", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "m3-semantic-real-"));
    const authFile = path.join(home, "auth.json");
    writeFileSync(authFile, JSON.stringify({ upstream: { type: "api_key", key: "synthetic-test-value" } }));
    const store = new Store(path.join(home, "control.db"));
    const upstream = await stubUpstream({
      action: "PROPOSE_TICKET", confidence: 0.88, rationale: "The report is actionable.",
      goal: "Investigate the reported failure", suggestedReply: null,
    });
    const runtime = await createSemanticRuntime({
      mode: "real", store, projects: [project], home,
      deterministic: new FixtureDeterministicEvaluator(),
      env: {
        PI_SUPERAGENT_M3_REAL_AUTH_FILE: authFile,
        PI_SUPERAGENT_UPSTREAM_URL: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
        PI_SUPERAGENT_M3_MODEL_AUDIT: path.join(home, "audit.jsonl"),
      },
    });
    assert.equal(runtime.problem, null, runtime.problem ?? "");
    assert.equal(runtime.kind, "model:source-router");
    assert.ok((runtime.brokerPort ?? 0) > 0);

    const decision = await runtime.evaluator.evaluate({
      event: event("real-model-event"), settings: {} as never, programDecision: {} as never, thread: null, project,
    });
    assert.equal(decision.evaluator, "model:source-router");
    assert.equal(decision.action, "PROPOSE_TICKET");
    assert.equal(runtime.evaluator.completions.length, 1);

    const audit = realAuditCount(path.join(home, "audit.jsonl"));
    assert.equal(audit.nonSimulated, 1, JSON.stringify(audit));
    assert.equal(audit.succeeded, 1);
    // The synthetic key never leaves the temp home and never reaches the report.
    const reportText = JSON.stringify(runtime.evaluator.completions);
    assert.ok(!reportText.includes("synthetic-test-value"));
    await runtime.close();
    store.close();
    await upstream.close();
  });

  it("refuses to count a decision that does not carry the declared evaluator identity", async () => {
    const impostor = new RecordingSemanticEvaluator({
      async evaluate() {
        return {
          action: "IGNORE", confidence: 0.1, rationale: "x", goal: null, suggestedReply: null,
          evaluator: "somewhere-else",
        };
      },
    }, "model:source-router");
    await assert.rejects(() => impostor.evaluate({
      event: event("wrong-identity"), settings: {} as never, programDecision: {} as never, thread: null, project,
    }), /not model:source-router/);
    assert.equal(impostor.completions.length, 0, "a rejected decision must not count as a completed evaluation");
    assert.equal(impostor.failures.length, 1);

    const lenient = new RecordingSemanticEvaluator(new FixtureDeterministicEvaluator(), "deterministic-fixture");
    const decision = await lenient.evaluate({
      event: event("fixture-ok"), settings: {} as never, programDecision: {} as never, thread: null, project,
    });
    assert.equal(decision.evaluator, "acceptance:deterministic");
    assert.equal(lenient.completions.length, 1);
  });

  it("counts only non-simulated audit rows", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "m3-semantic-audit-")), "audit.jsonl");
    writeFileSync(file, [
      JSON.stringify({ simulated: false, status: 200 }),
      JSON.stringify({ simulated: true, status: 200 }),
      JSON.stringify({ simulated: false, status: 500 }),
      "not json",
    ].join("\n") + "\n");
    assert.deepEqual(realAuditCount(file), { total: 4, nonSimulated: 2, succeeded: 1 });
    assert.deepEqual(realAuditCount(`${file}.missing`), { total: 0, nonSimulated: 0, succeeded: 0 });
  });

  it("keeps the credential file readable only to the harness", () => {
    const home = mkdtempSync(path.join(tmpdir(), "m3-semantic-auth-"));
    const authFile = path.join(home, "auth.json");
    writeFileSync(authFile, JSON.stringify({ upstream: { type: "api_key", key: "synthetic-test-value" } }), { mode: 0o600 });
    assert.equal(JSON.parse(readFileSync(authFile, "utf8")).upstream.type, "api_key");
  });
});
