import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { currentHostIsApproved, offTargetReason } from "./target-host.mjs";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const evidenceLevel = process.env.PI_SUPERAGENT_BUDGET_PROBE_LEVEL ?? "production";
const outputPath = path.resolve(
  process.env.PI_SUPERAGENT_A25_RESULT
    ?? path.join(
      productRoot,
      "artifacts",
      "acceptance",
      evidenceLevel === "production" ? "a25-budget-production.json" : "a25-budget-fixture.json",
    ),
);
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "C:\\PiSuperAgent\\control\\agent\\auth.json";
const importProduct = (relative) => import(pathToFileURL(path.join(productRoot, relative)).href);
const { Store } = await importProduct("apps/server/dist/store/store.js");
const { ModelBroker } = await importProduct("apps/server/dist/broker/model-broker.js");
const { createMandate } = await importProduct("packages/contracts/dist/index.js");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writeResult(value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const result = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    simulated: evidenceLevel !== "production",
    evidenceKind: evidenceLevel === "production"
      ? "target_real_model_budget_probe"
      : "real_model_budget_probe_fixture",
    modelExecuted: value.modelExecuted ?? false,
    ...value,
  };
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(outputPath, serialized, { encoding: "utf8", mode: 0o600 });
  writeFileSync(`${outputPath}.sha256`, `${sha256(serialized)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "PASS" ? 0 : result.status === "NOT_RUN" ? 2 : 1;
  return result.status;
}

function contractFor(ticketId) {
  return {
    schemaVersion: "0.1",
    ticketId,
    projectId: "a25-acceptance",
    goal: "Verify trusted token accounting and the terminal budget fence",
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commands: [{
      id: "check",
      label: "Version check",
      executable: process.execPath,
      args: ["--version"],
      timeoutMs: 30_000,
    }],
    acceptance: [{ id: "A1", text: "Token accounting is exact", required: true }],
    baseCommit: "a".repeat(40),
    policyVersion: "a25-v1",
    budget: {
      activeMinutes: 30,
      repairRounds: 5,
      tokenLimit: 200_000,
      roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 },
    },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" },
    remoteWrite: false,
    productionAccess: false,
  };
}

function createRunningTicket(store) {
  const event = {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: "a25-acceptance",
    receivedAt: new Date().toISOString(),
    actor: { id: "Acceptance", displayName: "Acceptance" },
    requestText: "Exercise one small real model request and the exact token fence",
    metadata: {},
  };
  const ticket = store.receiveEvent(event);
  store.saveProposal(ticket.id, {
    goal: event.requestText,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: ["check"],
    acceptance: [{ id: "A1", text: "Token accounting is exact", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Send one bounded request", "Close the budget fence"],
  });
  const mandate = createMandate({
    mandateId: randomUUID(),
    contract: contractFor(ticket.id),
    confirmedBy: "Acceptance",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId);
  store.updateAssignment(assignment.id, { state: "RUNNING" });
  store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.openBudgetSegment(ticket.id, assignment.id);
  return { ticketId: ticket.id, mandate, assignment };
}

function recordSyntheticUsage(store, ticketId, mandateId, assignmentId, role, total) {
  if (total <= 0) return;
  store.recordUsage({
    role,
    ticketId,
    mandateId,
    assignmentId,
    requestId: `a25-synthetic-${randomUUID()}`,
    attempt: 1,
    input: total,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total,
    simulated: true,
    createdAt: new Date().toISOString(),
  });
}

async function waitForUsage(store, ticketId) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const usage = store.listUsage(ticketId);
    if (usage.length) return usage;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Broker response ended without a persisted usage record.");
}

async function waitForAudit(auditFile) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (existsSync(auditFile)) {
      const entries = readFileSync(auditFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
      if (entries.length) return entries;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Broker response ended without a persisted audit entry.");
}

async function runProbe() {
  if (evidenceLevel === "production" && !currentHostIsApproved()) {
    writeResult({
      status: "NOT_RUN",
      reason: offTargetReason("A25"),
    });
    return;
  }
  if (evidenceLevel === "production" && !existsSync(authFile)) {
    writeResult({
      status: "NOT_RUN",
      reason: "The Model provider credential is unavailable.",
    });
    return;
  }

  const root = mkdtempSync(path.join(tmpdir(), `superagent-a25-${evidenceLevel}-`));
  const store = new Store(path.join(root, "control.db"));
  const auditFile = path.join(root, "model-usage.jsonl");
  let upstream = null;
  let broker = null;
  try {
    const { ticketId, mandate, assignment } = createRunningTicket(store);
    const upstreamRequests = [];
    const brokerOptions = {
      store,
      authFile,
      auditFile,
      port: 0,
      simulated: evidenceLevel !== "production",
    };
    if (evidenceLevel === "fixture") {
      upstream = createServer((request, response) => {
        const chunks = [];
        request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        request.on("end", () => {
          upstreamRequests.push({
            model: JSON.parse(Buffer.concat(chunks).toString("utf8")).model,
            authorizationPresent: Boolean(request.headers.authorization),
          });
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "x-request-id": "a25-fixture-upstream",
          });
          response.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
          response.write('data: {"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11}}\n\n');
          response.end("data: [DONE]\n\n");
        });
      });
      await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("A25 fixture upstream did not bind.");
      brokerOptions.upstreamUrl = `http://127.0.0.1:${address.port}/v1/chat/completions`;
      brokerOptions.upstreamKeyForTest = "fixture-not-a-credential";
    }

    broker = new ModelBroker(brokerOptions);
    await broker.start();
    const token = broker.issueToken({
      ticketId,
      mandateId: mandate.mandateId,
      assignmentId: assignment.id,
      leaseGeneration: assignment.leaseGeneration,
      role: "Worker",
      ttlMs: 5 * 60_000,
    }).token;
    const base = `http://127.0.0.1:${broker.port}`;
    const requestBody = {
      messages: [{ role: "user", content: "Reply with exactly OK." }],
      max_tokens: 12,
      temperature: 0,
    };
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(120_000),
    });
    const responseBody = await response.text();
    assert.equal(response.status, 200, `Real broker request failed with HTTP ${response.status}.`);
    const usage = await waitForUsage(store, ticketId);
    const executionUsage = usage.find((record) => record.role === "Worker");
    assert.ok(executionUsage, "Broker request did not persist Worker usage.");
    assert.equal(executionUsage.simulated, evidenceLevel !== "production");
    assert.equal(
      executionUsage.input
        + executionUsage.output
        + executionUsage.cacheRead
        + executionUsage.cacheWrite,
      executionUsage.total,
    );
    assert.ok(executionUsage.total > 0);
    const auditEntries = await waitForAudit(auditFile);
    assert.equal(auditEntries.length, 1);
    const audit = auditEntries[0];
    assert.equal(audit.status, 200);
    assert.equal(audit.completed, true);
    assert.equal(audit.usage.total, executionUsage.total);
    assert.equal(audit.simulated, evidenceLevel !== "production");

    const beforeTopUp = store.getTask(ticketId).usage;
    recordSyntheticUsage(
      store,
      ticketId,
      mandate.mandateId,
      assignment.id,
      "Worker",
      150_000 - beforeTopUp.tokens.total,
    );
    recordSyntheticUsage(store, ticketId, mandate.mandateId, assignment.id, "Router", 20_000);
    recordSyntheticUsage(store, ticketId, mandate.mandateId, assignment.id, "Reviewer", 30_000);
    const atBoundary = store.getTask(ticketId).usage;
    assert.equal(atBoundary.tokens.total, 200_000);
    assert.throws(
      () => store.reserveUsage({
        ticketId,
        mandateId: mandate.mandateId,
        role: "Worker",
        amount: 1,
      }),
      /TOKEN_BUDGET_EXHAUSTED/,
    );

    const auditLinesBeforeFence = readFileSync(auditFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    const fence = await fetch(`${base}/fence`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(fence.status, 409);
    const blockedRequest = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(blockedRequest.status, 409);
    await blockedRequest.text();
    const auditLinesAfterFence = readFileSync(auditFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    assert.equal(auditLinesAfterFence, auditLinesBeforeFence, "blocked request must not create an upstream attempt.");
    const afterFence = store.getTask(ticketId).usage;
    assert.equal(afterFence.tokens.total, 200_000);
    assert.equal(store.getTask(ticketId).state, "BUDGET_EXHAUSTED");
    if (evidenceLevel === "fixture") {
      assert.equal(upstreamRequests.length, 1);
      assert.equal(upstreamRequests[0].model, "deepseek-v4.1-flash");
    }

    writeResult({
      status: "PASS",
      modelExecuted: evidenceLevel === "production",
      matrix: [{ id: "A25", status: "PASS" }],
      realRequest: {
        provider: "upstream",
        model: "deepseek-v4.1-flash",
        responseStatus: response.status,
        responseBodySha256: sha256(responseBody),
        responseBodyNonEmpty: responseBody.length > 0,
        usage: {
          input: executionUsage.input,
          output: executionUsage.output,
          cacheRead: executionUsage.cacheRead,
          cacheWrite: executionUsage.cacheWrite,
          total: executionUsage.total,
          simulated: executionUsage.simulated,
          requestId: executionUsage.requestId,
          attempt: executionUsage.attempt,
        },
        brokerAudit: {
          requestId: audit.requestId,
          attempt: audit.attempt,
          status: audit.status,
          upstreamRequestId: audit.upstreamRequestId,
          completed: audit.completed,
          simulated: audit.simulated,
          usage: audit.usage,
        },
        persistedUsageMatchesAudit: true,
      },
      boundary: {
        realUsageTotal: beforeTopUp.tokens.total,
        syntheticTopUp: {
          disclosedAsSimulated: true,
          workerTotalAdded: 150_000 - beforeTopUp.tokens.total,
          routerAdded: 20_000,
          reviewerAdded: 30_000,
        },
        totalTokens: atBoundary.tokens.total,
        roleTotals: { worker: 150_000, router: 20_000, reviewer: 30_000 },
        reservationAtBoundaryDenied: true,
        fenceStatus: fence.status,
        blockedModelRequestStatus: blockedRequest.status,
        blockedModelRequestCreatedUpstreamAttempt: auditLinesAfterFence !== auditLinesBeforeFence,
        usageAfterFence: afterFence.tokens.total,
        stateAfterFence: store.getTask(ticketId).state,
      },
      notes: [
        evidenceLevel === "production"
          ? "The real upstream request proves live usage normalization and persistence."
          : "The fixture request proves broker normalization and persistence against a local SSE upstream.",
        "Synthetic usage is explicitly marked simulated solely to place the isolated ticket exactly at the 200,000-token boundary.",
        "No production database or Ticket was used.",
      ],
    });
  } finally {
    if (broker) await broker.stop();
    store.close();
    if (upstream) await new Promise((resolve) => upstream.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

runProbe().catch((error) => {
  writeResult({
    status: "FAIL",
    reason: error instanceof Error ? error.message : String(error),
  });
});
