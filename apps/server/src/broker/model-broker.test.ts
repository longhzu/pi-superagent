import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { createMandate, type ModelRole, type SourceEvent, type TaskContract } from "@superagent/contracts";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { ModelBroker } from "./model-broker.js";
import { TOKEN_ESTIMATION } from "../domain/policy.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

// The declared allowance for the durable Router proposal path, read once so the assertions below fail loudly
// if the declaration ever stops being what the operator ruled, instead of drifting against an absent value.
const PROPOSAL_ALLOWANCE = TOKEN_ESTIMATION.outputCallRules["Router:router"]?.maxTokens;
if (typeof PROPOSAL_ALLOWANCE !== "number") {
  throw new Error("TOKEN_ESTIMATION must declare a numeric allowance for the Router proposal path.");
}

async function fixture(
  includeUsage: boolean | number,
  usageDelayMs = 0,
  rawSse?: string,
  upstreamBehavior: "normal" | "hang" | "stall" = "normal",
  brokerOptions: { upstreamTimeoutMs?: number } = {},
  // The Router role carries an output floor at the single allowance authority (operator ruling
  // 2026-12-01, narrowed by system category in the 2026-12-02 correction), so a test that wants "the allowance
  // follows the request" simply does not name the proposal category.
  role: ModelRole = "Router",
  systemCategory: string | null = null,
) {
  const directory = mkdtempSync(join(tmpdir(), "superagent-broker-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => store.close());
  let upstreamModel: string | null = null;
  let upstreamMaxTokens: number | null | undefined;
  const event: SourceEvent = { id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Test trusted broker accounting", metadata: {} };
  const ticket = store.receiveEvent(event);
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      upstreamModel = JSON.parse(Buffer.concat(chunks).toString("utf8")).model;
      upstreamMaxTokens = JSON.parse(Buffer.concat(chunks).toString("utf8")).max_tokens ?? null;
      if (upstreamBehavior === "hang") return;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (upstreamBehavior === "stall") {
        response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        return;
      }
      response.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
      const finish = (): void => {
        if (rawSse !== undefined) {
          response.end(rawSse);
          return;
        }
        if (includeUsage) {
          const total = typeof includeUsage === "number" ? includeUsage : 7;
          response.write(`data: ${JSON.stringify({
            usage: {
              prompt_tokens: Math.max(0, total - 2),
              completion_tokens: Math.min(2, total),
              total_tokens: total,
            },
          })}\n\n`);
        }
        response.end("data: [DONE]\n\n");
      };
      if (usageDelayMs > 0) setTimeout(finish, usageDelayMs);
      else finish();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    (upstream as Server).closeAllConnections();
    (upstream as Server).close(() => resolve());
  }));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("No upstream port");
  const broker = new ModelBroker({ store, authFile: "", auditFile: join(directory, "usage.jsonl"), upstreamUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`, upstreamKeyForTest: "fake", port: 0, simulated: true, ...brokerOptions });
  await broker.start();
  cleanups.push(() => broker.stop());
  const brokerAddress = broker["server"]!.address();
  if (!brokerAddress || typeof brokerAddress === "string") throw new Error("No broker port");
  const token = systemCategory
    ? broker.issueSystemToken({ category: systemCategory, role }).token
    : broker.issueToken({ ticketId: ticket.id, mandateId: null, assignmentId: null, role }).token;
  return {
    store, broker, ticketId: ticket.id, token,
    url: `http://127.0.0.1:${brokerAddress.port}/v1/chat/completions`,
    brokerUrl: `http://127.0.0.1:${brokerAddress.port}`,
    auditFile: join(directory, "usage.jsonl"),
    getUpstreamModel: () => upstreamModel,
    getUpstreamMaxTokens: () => upstreamMaxTokens,
  };
}

describe("role-scoped model broker", () => {
  it("records real attempt usage once", async () => {
    const { store, ticketId, token, url, getUpstreamModel } = await fixture(true);
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(getUpstreamModel(), "deepseek-v4.1-flash");
    assert.equal(store.getTask(ticketId).usage.tokens.total, 7);
  });
  it("enters BUDGET_UNMETERED on missing usage", async () => {
    const { store, ticketId, token, url } = await fixture(false);
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
    await response.text();
    assert.equal(store.getTask(ticketId).state, "BUDGET_UNMETERED");
  });

  it("prices a request at the calibrated rate and records where the rate came from", async () => {
    const { token, url, auditFile } = await fixture(true);
    const body = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(300) }] });
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
    await response.text();
    assert.equal(response.status, 200);
    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim()) as Record<string, unknown>;
    // deepseek-v4.1-flash is not calibrated, so the declared fallback applies: one token per character.
    const expectedPrompt = Math.ceil(body.length * TOKEN_ESTIMATION.fallback.tokensPerCharacter);
    assert.equal(audit.estimationCalibrated, false);
    assert.equal(audit.estimationTokensPerCharacter, TOKEN_ESTIMATION.fallback.tokensPerCharacter);
    // Task-scope Router calls are outside the proposal rule, so the reservation is priced at the ordinary
    // default allowance - the 2026-11-30 requirement that pricing and permitting agree, unchanged.
    assert.equal(audit.reservationEstimate, expectedPrompt + TOKEN_ESTIMATION.outputReserveDefaultTokens);
    assert.match(String(audit.estimationProvenance), /conservative fallback/, "the record must say which figure was used and why");
  });

  it("audits a request refused at reservation time instead of vanishing silently", async () => {
    // Router's ceiling is small enough that an oversized prompt is refused before anything is sent.
    // The refusal has to be visible in the audit trail: a missing line and a refused request used to be
    // indistinguishable, which is how a broker that blocks everything can look like a broker that is idle.
    const { store, ticketId, token, url, auditFile, getUpstreamModel } = await fixture(true);
    const body = JSON.stringify({ messages: [{ role: "user", content: "y".repeat(90_000) }] });
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
    assert.equal(response.status, 429);
    assert.equal(store.getTask(ticketId).state, "BUDGET_EXHAUSTED");
    assert.equal(getUpstreamModel(), null, "nothing may reach the upstream once the reservation is refused");
    assert.equal(existsSync(auditFile), true, "a refusal must still produce an audit record");
    const lines = readFileSync(auditFile, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, `expected exactly one audit record for one refused request, got ${lines.length}`);
    const audit = JSON.parse(lines[0] as string) as Record<string, unknown>;
    assert.equal(typeof audit.reservationEstimate, "number");
    assert.equal(audit.failureCode, "token_reservation_exhausted");
    // The upstream was never contacted: status stays 0 and usage stays null. That combination is how a
    // refusal is told apart from an answered request, and from an idle broker, in the same record.
    assert.equal(audit.status, 0);
    assert.equal(audit.usage, null);
    assert.match(String(audit.reservationRefusal), /TOKEN_BUDGET_EXHAUSTED/);
    assert.equal(audit.completed, false);
    // And the reason written on the Ticket has to be the fence that refused, not a sentence about the Mandate.
    // This case is a Router lease with a 90,000 character body: the role ceiling of 20,000 refuses it long
    // before the 200,000 aggregate is anywhere near full, and the old text told the opposite story.
    assert.match(String(audit.reservationRefusal), /reason=ROLE_CEILING\b/, "the audit must name the fence that bound");
    const failureReason = store.getTask(ticketId).failureReason ?? "";
    assert.match(failureReason, /Router role ceiling/, `Ticket reason was: ${failureReason}`);
    assert.doesNotMatch(failureReason, /exceed the approved Mandate/,
      `the Mandate was not the constraint here, and the reason must not claim it was: ${failureReason}`);
  });
  it("records choice-scoped usage and sanitized stream diagnostics", async () => {
    const rawSse = [
      'data: {"id":"resp-choice","choices":[{"delta":{},"finish_reason":"tool_calls","usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_cache_hit_tokens":3}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const { store, ticketId, token, url, auditFile } = await fixture(false, 0, rawSse);
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "private acceptance prompt" }] }) });
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(store.getTask(ticketId).usage.tokens.total, 12);
    assert.equal(store.getTask(ticketId).state, "DRAFT");
    const audit = readFileSync(auditFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].usage, { input: 7, output: 2, cacheRead: 3, cacheWrite: 0, total: 12 });
    assert.deepEqual(audit[0].stream.usageLocations, ["choice"]);
    assert.deepEqual(audit[0].stream.finishReasons, ["tool_calls"]);
    assert.deepEqual(audit[0].usageDiagnostics.computed, { input: 7, output: 2, cacheRead: 3, cacheWrite: 0, total: 12 });
    assert.equal(audit[0].usageDiagnostics.rejectionReason, null);
    assert.equal(audit[0].stream.responseId, "resp-choice");
    assert.equal(audit[0].stream.done, true);
    assert.equal(readFileSync(auditFile, "utf8").includes("private acceptance prompt"), false);
  });
  it("fails closed for nested usage and records error frames without prompt content", async () => {
    const rawSse = [
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"data":{"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}}\n\n',
      'data: {"error":{"code":"upstream_error","type":"server_error","message":"private error detail"}}\n\n',
      "data: {malformed}\n\n",
      "data: [DONE]\n\n",
    ].join("");
    const { store, ticketId, token, url, auditFile } = await fixture(false, 0, rawSse);
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
    await response.text();
    assert.equal(store.getTask(ticketId).state, "BUDGET_UNMETERED");
    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim());
    assert.equal(audit.usage, null);
    assert.equal(audit.stream.usageEventCount, 0);
    assert.deepEqual(audit.stream.errorCodes, ["upstream_error"]);
    assert.deepEqual(audit.stream.errorTypes, ["server_error"]);
    assert.equal(audit.stream.malformedEvents, 1);
    assert.equal(audit.usageDiagnostics.rejectionReason, "usage_not_object");
    assert.equal(readFileSync(auditFile, "utf8").includes("private error detail"), false);
  });
  it("meters delayed choice usage after the streaming client disconnects", async () => {
    const rawSse = 'data: {"choices":[{"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":15,"completion_tokens":2,"total_tokens":17}}]}\n\ndata: [DONE]\n\n';
    const { store, ticketId, token, url } = await fixture(false, 50, rawSse);
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
    const reader = response.body?.getReader();
    assert.ok(reader);
    await reader.read();
    await reader.cancel();
    const deadline = Date.now() + 2_000;
    while (store.listUsage(ticketId).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(store.getTask(ticketId).state, "DRAFT");
    assert.equal(store.getTask(ticketId).usage.tokens.total, 17);
  });
  it("audits contradictory numeric usage while keeping the budget fence closed", async () => {
    const rawSse = 'data: {"usage":{"prompt_tokens":20,"completion_tokens":5,"total_tokens":30,"prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":2},"completion_tokens_details":{"reasoning_tokens":4}}}\n\ndata: [DONE]\n\n';
    const { store, ticketId, token, url, auditFile } = await fixture(false, 0, rawSse);
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "private acceptance prompt" }] }) });
    await response.text();
    assert.equal(store.getTask(ticketId).state, "BUDGET_UNMETERED");
    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim());
    assert.equal(audit.usage, null);
    assert.equal(audit.usageDiagnostics.rejectionReason, "total_mismatch");
    assert.deepEqual(audit.usageDiagnostics.computed, { input: 15, output: 5, cacheRead: 3, cacheWrite: 2, total: 30 });
    assert.equal(audit.stream.usageEvents[0].raw["completion_tokens_details.reasoning_tokens"], 4);
    assert.equal(readFileSync(auditFile, "utf8").includes("private acceptance prompt"), false);
  });
  it("continues metering upstream usage after the streaming client disconnects", async () => {
    const { store, ticketId, token, url } = await fixture(17, 50);
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    const reader = response.body?.getReader();
    assert.ok(reader);
    await reader.read();
    await reader.cancel();

    const deadline = Date.now() + 2_000;
    while (store.listUsage(ticketId).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(store.getTask(ticketId).state, "DRAFT");
    assert.equal(store.getTask(ticketId).usage.tokens.total, 17);
    assert.equal(store.listUsage(ticketId).length, 1);
  });
  it("stops promptly while an upstream request is hanging", async () => {
    const { store, broker, ticketId, token, url, auditFile } = await fixture(true, 0, undefined, "hang", { upstreamTimeoutMs: 60_000 });
    const pending = fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "private acceptance prompt" }] }),
    }).then(() => undefined, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const startedAt = Date.now();
    await broker.stop();
    assert.ok(Date.now() - startedAt < 2_000, "broker.stop() waited for the hanging upstream request");
    await pending;
    assert.equal(store.getTask(ticketId).state, "DRAFT");
    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim());
    assert.equal(audit.failureCode, "broker_stopped");
    assert.equal(audit.completed, false);
    assert.equal(readFileSync(auditFile, "utf8").includes("private acceptance prompt"), false);
  });
  it("times out a stalled upstream and fails closed without leaking prompt content", async () => {
    const { store, ticketId, token, url, auditFile } = await fixture(false, 0, undefined, "stall", { upstreamTimeoutMs: 300 });
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "private acceptance prompt" }] }),
    });
    assert.equal(response.status, 200);
    await assert.rejects(response.text());
    const deadline = Date.now() + 2_000;
    while (!existsSync(auditFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(store.getTask(ticketId).state, "BUDGET_UNMETERED");
    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim());
    assert.equal(audit.failureCode, "upstream_timeout");
    assert.equal(audit.usage, null);
    assert.equal(audit.completed, false);
    assert.equal(readFileSync(auditFile, "utf8").includes("private acceptance prompt"), false);
  });
  it("meters system coordination usage without consuming a Ticket Mandate", async () => {
    const { store, broker, ticketId, url } = await fixture(true);
    const systemToken = broker.issueSystemToken({ category: "router" }).token;
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${systemToken}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(store.getTask(ticketId).usage.tokens.total, 0);
    assert.equal(store.getSystemBudgetUsage().daily.used, 7);
    assert.equal(store.listSystemUsageRecords()[0]?.category, "router");
  });
  /**
   * Brings a Ticket up RUNNING with a live Worker lease, then parks it in WAITING_USER. Shared by the two
   * suspension tests so the setup cannot drift between them.
   */
  async function suspendedFixture() {
    const { store, broker, brokerUrl, ticketId } = await fixture(true);
    const ticket = store.getTask(ticketId);
    const contract: TaskContract = {
      schemaVersion: "0.1", ticketId, projectId: "demo", goal: "Read Agent status while waiting.",
      audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
      commands: [], acceptance: [{ id: "A1", text: "Status is readable", required: true }],
      baseCommit: "a".repeat(40), policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({
      mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
    });
    store.saveProposal(ticketId, {
      goal: contract.goal, audience: contract.audience, includedScope: contract.includedScope,
      excludedScope: contract.excludedScope, allowedRoots: contract.allowedRoots, commandIds: [],
      acceptance: contract.acceptance, risks: [], ambiguities: [], steps: ["Read status"],
    });
    store.saveContractAndQueue(mandate);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
    store.updateAssignment(assignment.id, { state: "RUNNING" });
    const root = store.createAgentNode({
      ticketId, parentAgentId: null, parentAssignmentId: assignment.id, workerSlot: assignment.workerSlot,
      mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration, goal: "Own the test.",
      allowedRoots: ["src"],
    });
    broker.setAgentRuntime({
      delegate: async () => { throw new Error("delegate must remain fenced"); },
      statusFor: async () => root,
      cancel: async () => ({ agentNodeIds: [] }),
      startJob: async () => { throw new Error("jobs must remain fenced"); },
      jobStatusFor: async () => { throw new Error("jobs must remain fenced"); },
      stopOwnedJob: async () => { throw new Error("jobs must remain fenced"); },
    });
    const token = broker.issueToken({
      ticketId, mandateId: mandate.mandateId, assignmentId: assignment.id,
      agentNodeId: root.id, leaseGeneration: assignment.leaseGeneration, role: "Worker",
    }).token;
    store.updateTask(ticket.id, { state: "WAITING_USER" });
    store.updateAssignment(assignment.id, { state: "WAITING_USER" });
    return { store, broker, brokerUrl, ticketId, ticket, mandate, assignment, root, token };
  }

  it("allows read-only Agent status while waiting for user but keeps mutation tools fenced", async () => {
    const { store, brokerUrl, ticketId, root, token } = await suspendedFixture();

    const status = await fetch(`${brokerUrl}/v1/agents/status`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ agentNodeId: root.id }),
    });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).agent.id, root.id);

    const mutation = await fetch(`${brokerUrl}/v1/agents/delegate`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "read_only", goal: "This mutation must remain blocked." }),
    });
    assert.equal(mutation.status, 409);
    assert.match((await mutation.json()).message, /BUDGET_FENCE_STATE_WAITING_USER/);
  });

  // Item two of the operator's 2026-11-30 list. The refusal on WAITING_USER was already asserted above; what
  // was missing is the two halves that make "suspended costs nothing" a claim rather than a hope: nothing is
  // booked by the refused call, and the documented approval path really does let the same call through, so the
  // fence is a pause and not a dead end.
  it("books no usage while suspended and admits the same call after the approval path resumes it", async () => {
    const { store, brokerUrl, ticketId, mandate, assignment, root, token } = await suspendedFixture();
    const usageBefore = store.listUsage(ticketId);
    const eventsBefore = store.listEvents(ticketId).length;

    const refused = await fetch(`${brokerUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "work while parked" }] }),
    });
    await refused.text();
    assert.notEqual(refused.status, 200, "a suspended Ticket must not be able to spend model tokens");
    assert.deepEqual(store.listUsage(ticketId).map((row) => row.requestId), usageBefore.map((row) => row.requestId),
      "the refused call must not create a usage row");
    assert.equal(store.listUsage(ticketId).length, usageBefore.length);
    assert.ok(store.listEvents(ticketId).length >= eventsBefore, "refusal bookkeeping must not delete history");

    // The scheduler's resume path: a PendingAction bound to this assignment and approval hash is decided,
    // consumed, and then resumed. resumeFromPendingAction is exactly what scheduler.ts calls after its own
    // "is this action current" check passes.
    const inputDigest = "d".repeat(64);
    const action = {
      id: randomUUID(), ticketId, assignmentId: assignment.id, agentNodeId: root.id,
      workerSlot: assignment.workerSlot, leaseGeneration: assignment.leaseGeneration,
      approvalHash: mandate.approvalHash, toolName: "shell", reason: "approve to continue",
      summary: "resume probe", inputDigest, state: "PENDING" as const,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    store.createPendingAction(action);
    // The store binds ticket, assignment, agent, slot, lease generation, approval hash and input digest into one
    // UPDATE and reports a mismatch by changing zero rows - scheduler.ts:360 turns that false into the error.
    // Asserted as false rather than a throw because that is the real contract; my first draft expected an
    // exception and the test was wrong, not the product.
    assert.equal(
      store.decidePendingAction({ ...action, actionId: action.id, approvalHash: "f".repeat(64), decision: "APPROVED", actor: "Administrator", decisionOperationId: randomUUID(), remember: false }),
      false,
      "a decision with the wrong approval hash must not be accepted",
    );
    assert.equal(store.getPendingAction?.(action.id)?.state ?? "PENDING", "PENDING", "a refused decision leaves the action pending");
    assert.equal(store.decidePendingAction({ ...action, actionId: action.id, decision: "APPROVED", actor: "Administrator", decisionOperationId: randomUUID(), remember: false }), true);
    store.consumePendingAction(action.id);
    store.resumeFromPendingAction(action);
    assert.equal(store.getTask(ticketId).state, "RUNNING");

    const resumed = await fetch(`${brokerUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "work after resume" }] }),
    });
    // The broker relays SSE, so there is no JSON body to inspect. The ledger rows are the evidence, and they are
    // what the claim is actually about.
    const resumedText = await resumed.text();
    assert.equal(resumed.status, 200, `resume must let the identical call through: ${resumed.status} ${resumedText.slice(0, 120)}`);
    const usageAfter = store.listUsage(ticketId);
    assert.equal(usageAfter.length, usageBefore.length + 1, "exactly one new usage row, from the resumed call");
    assert.equal(usageAfter.at(-1)?.ticketId, ticketId);
    assert.ok((usageAfter.at(-1)?.total ?? 0) > 0, "the resumed call must be metered");
    assert.equal(usageAfter.at(-1)?.role, "Worker");
  });


  it("fences a canceled AgentNode even while its Ticket and Assignment remain current", async () => {
    const { store, broker, brokerUrl, ticketId } = await fixture(true);
    const ticket = store.getTask(ticketId);
    const contract: TaskContract = {
      schemaVersion: "0.1", ticketId, projectId: "demo", goal: "Fence a canceled AgentNode.",
      audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
      commands: [], acceptance: [{ id: "A1", text: "Canceled work is fenced", required: true }],
      baseCommit: "a".repeat(40), policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({
      mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
    });
    store.saveProposal(ticketId, {
      goal: contract.goal, audience: contract.audience, includedScope: contract.includedScope,
      excludedScope: contract.excludedScope, allowedRoots: contract.allowedRoots, commandIds: [],
      acceptance: contract.acceptance, risks: [], ambiguities: [], steps: ["Fence"],
    });
    store.saveContractAndQueue(mandate);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
    store.updateAssignment(assignment.id, { state: "RUNNING" });
    const root = store.createAgentNode({
      ticketId, parentAgentId: null, parentAssignmentId: assignment.id, workerSlot: assignment.workerSlot,
      mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration, goal: "Own the test.",
      allowedRoots: ["src"],
    });
    store.updateAgentNode(root.id, { state: "RUNNING" });
    const token = broker.issueToken({
      ticketId, mandateId: mandate.mandateId, assignmentId: assignment.id,
      agentNodeId: root.id, leaseGeneration: assignment.leaseGeneration, role: "Worker",
    }).token;
    store.updateAgentNode(root.id, { state: "CANCELLED" });
    const response = await fetch(`${brokerUrl}/fence`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).message, /BUDGET_FENCE_AGENT_STATE_CANCELLED/);
  });

  it("rolls descendant usage into the parent Mandate and fences the next model call", async () => {
    const { store, broker, brokerUrl, ticketId, url } = await fixture(70_000);
    const ticket = store.getTask(ticketId);
    const contract: TaskContract = {
      schemaVersion: "0.1", ticketId, projectId: "demo", goal: "Aggregate descendant usage.",
      audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
      commands: [], acceptance: [{ id: "A1", text: "Usage is aggregated", required: true }],
      baseCommit: "a".repeat(40), policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({
      mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
    });
    store.saveProposal(ticketId, {
      goal: contract.goal, audience: contract.audience, includedScope: contract.includedScope,
      excludedScope: contract.excludedScope, allowedRoots: contract.allowedRoots, commandIds: [],
      acceptance: contract.acceptance, risks: [], ambiguities: [], steps: ["Use three Agents"],
    });
    store.saveContractAndQueue(mandate);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
    store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
    store.updateAssignment(assignment.id, { state: "RUNNING" });
    const root = store.createAgentNode({
      ticketId, parentAgentId: null, parentAssignmentId: assignment.id, workerSlot: "worker-1",
      mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration, goal: "Own usage.",
      allowedRoots: ["src"],
    });
    store.updateAgentNode(root.id, { state: "RUNNING" });
    const children = ["worker-2", "worker-3", "worker-4"].map((workerSlot, index) => {
      const child = store.createAgentNode({
        ticketId, parentAgentId: root.id, parentAssignmentId: assignment.id, workerSlot,
        mode: "read_only", depth: 1, leaseGeneration: assignment.leaseGeneration,
        goal: `Consume descendant budget ${index + 1}.`, allowedRoots: ["src"],
      });
      store.updateAgentNode(child.id, { state: "RUNNING" });
      return child;
    });
    for (const child of children) {
      const token = broker.issueToken({
        ticketId, mandateId: mandate.mandateId, assignmentId: assignment.id,
        agentNodeId: child.id, leaseGeneration: assignment.leaseGeneration, role: "Worker",
      }).token;
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ messages: [] }),
      });
      await response.text();
      assert.equal(response.status, 200);
    }

    assert.equal(store.getTask(ticketId).usage.tokens.total, 210_000);
    assert.deepEqual(
      new Set(store.listUsage(ticketId).map((record) => record.agentNodeId)),
      new Set(children.map((child) => child.id)),
    );
    assert.equal(store.getTask(ticketId).state, "BUDGET_EXHAUSTED");

    const fencedToken = broker.issueToken({
      ticketId, mandateId: mandate.mandateId, assignmentId: assignment.id,
      agentNodeId: root.id, leaseGeneration: assignment.leaseGeneration, role: "Worker",
    }).token;
    const fenced = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${fencedToken}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(fenced.status, 409);
    assert.match((await fenced.json()).message, /BUDGET_FENCE_STATE_BUDGET_EXHAUSTED/);
  });
});

describe("broker output cap (CARD-MAXTOKENS-OUTPUT-UNDERRESERVED, option B)", () => {
  // The measurement that opened this card: a call asking max_tokens 300 settled 1,218 output tokens, so the
  // reservation priced an output the upstream never bounded. These cases pin the enforcement, not the report.
  it("forwards exactly the output allowance the reservation priced", async () => {
    const { token, url, getUpstreamMaxTokens } = await fixture(true);
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "short" }], max_tokens: 999_999 }),
    });
    await response.text();

    assert.equal(getUpstreamMaxTokens(), TOKEN_ESTIMATION.outputReserveMaxTokens,
      "a request cannot buy more output than the reserve ceiling it was priced against");
  });

  it("cuts a stream whose reported output exceeds the allowance and keeps accounting truthful", async () => {
    // A usage frame claiming more completion tokens than the allowance is the exact signal; the broker must
    // stop reading, tell the client the turn ended for length, and still settle what actually arrived.
    const big = "z".repeat(500);
    const rawSse = [
      `data: {"choices":[{"delta":{"content":"${big}"}}]}\n\n`,
      `data: ${JSON.stringify({
        usage: { prompt_tokens: 100, completion_tokens: TOKEN_ESTIMATION.outputReserveMaxTokens + 5_000, total_tokens: 100 + TOKEN_ESTIMATION.outputReserveMaxTokens + 5_000 },
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const { store, ticketId, token, url, auditFile } = await fixture(true, 0, rawSse);
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "go" }] }),
    });
    const text = await response.text();

    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim()) as Record<string, unknown>;
    const cap = audit.outputCap as { triggered: boolean; reason: string; tokensReported: number };
    assert.equal(cap.triggered, true, "an overshooting stream must be recorded as capped");
    assert.equal(cap.reason, "reported_output_tokens");
    assert.ok(cap.tokensReported > Number(audit.outputAllowance));
    // The client sees a clean stop rather than a truncated socket.
    assert.match(text, /"finish_reason":"length"/);
    assert.match(text, /\[DONE\]/);
    // Truthful accounting: the spend that happened is booked, not quietly rewritten to the allowance.
    const usage = store.getTask(ticketId).usage.tokens;
    assert.equal(usage.output, TOKEN_ESTIMATION.outputReserveMaxTokens + 5_000);
    const events = store.listEvents(ticketId).map((event) => event.type);
    assert.ok(events.includes("budget_output_capped"), `ticket must carry the cap event, got ${events.join(",")}`);
  });

  it("falls back to a character backstop when the provider never sends a usage frame mid-stream", async () => {
    const delta = "q".repeat(1_000);
    const events = Array.from({ length: 30 }, () => `data: {"choices":[{"delta":{"reasoning_content":"${delta}"}}]}\n\n`);
    // No usage frame at all: only the character count can end this call, and it must end it.
    const rawSse = `${events.join("")}data: [DONE]\n\n`;
    // Driven as a system call outside the proposal rule, because the point here is the mechanism - a stream
    // with no usage frame can only be ended by allowance x 4 characters - and the proposal path is deliberately
    // given a far larger allowance by that rule.
    const { store, token, url, auditFile } = await fixture(true, 0, rawSse, "normal", {}, "Router", "source_router");
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "reason please" }], max_tokens: 8 }),
    });
    await response.text();

    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim()) as Record<string, unknown>;
    const cap = audit.outputCap as { triggered: boolean; reason: string; charactersObserved: number };
    assert.equal(cap.triggered, true);
    assert.equal(cap.reason, "character_backstop");
    assert.ok(Number(audit.outputAllowance) === 8, "the allowance follows the request, not a hardcoded number");
    assert.ok(cap.charactersObserved > 8 * 4, `the backstop is defined as allowance x 4 characters, saw ${cap.charactersObserved}`);
    // CARD-BUDGET-LEDGER-NOT-POINT-IN-TIME, the capped-call half: spend that left the account with no usage
    // event has to be visible in the ledger, described in observed units, and never with a manufactured number.
    const uncaptured = store.getBudgetLedger().uncapturedCalls;
    assert.equal(uncaptured.length, 1, "a capped stream must appear in the ledger without anyone searching for it");
    assert.equal(uncaptured[0]?.capReason, "character_backstop");
    assert.equal(uncaptured[0]?.tokens, null, "no token figure may be invented for a call that never reported one");
    assert.equal(uncaptured[0]?.captured, false);
    assert.equal(uncaptured[0]?.charactersObserved, cap.charactersObserved);
    // Asserted as a bound on the decision, not on latency: this fixture hands the whole body over in one
    // write, so the character count can only be checked after it lands. A real stream is cut chunk by chunk.
  });

  it("leaves a call inside its allowance untouched and reports no cap", async () => {
    const { token, url, auditFile } = await fixture(true);
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], max_tokens: 64 }),
    });
    const text = await response.text();

    assert.equal(text.includes('"finish_reason":"length"'), false, "a normal stream must not be rewritten");
    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim()) as Record<string, unknown>;
    assert.equal(audit.outputCap, null);
    assert.equal(audit.outputAllowance, 64);
  });

  it("carries the measured 32,781-character proposal stream to the end and books its usage", async () => {
    // The case this ruling exists for. On the live acceptance plane the PR #1 proposal streamed 32,781 characters
    // and was cut at ceil(8192 * 4) = 32,768; three earlier attempts were cut at ceil(4096 * 4) = 16,384 with
    // 16,388-16,407 characters. A cut stream carries no usage event, so the reservation settled with nothing and
    // the system-budget fuse switched persistentRouter off. Under the declared 16,384-token rule (backstop
    // 65,536 characters) the same payload must arrive whole and its usage must be recorded.
    const proposalBody = "a".repeat(500);
    const deltas = Array.from(
      { length: 66 },
      () => `data: ${JSON.stringify({ choices: [{ delta: { content: proposalBody } }] })}\n\n`,
    ).join("");
    const rawSse = `${deltas}data: ${JSON.stringify({
      usage: { prompt_tokens: 6_047, completion_tokens: 7_100, total_tokens: 13_147 },
    })}\n\ndata: [DONE]\n\n`;
    const { store, token, url, auditFile } = await fixture(false, 0, rawSse, "normal", {}, "Router", "router");
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "propose the ticket" }], max_tokens: 4_096 }),
    });
    const text = await response.text();
    const streamedCharacters = [...text.matchAll(/"content":"([^"]*)"/g)].reduce(
      (total, match) => total + (match[1] ?? "").length, 0,
    );

    assert.equal(response.status, 200);
    assert.equal(text.includes('"finish_reason":"length"'), false, "a Router proposal must not be cut short");
    // 66 deltas of 500 characters plus the fixture's leading "OK": past both backstops this ruling replaces.
    assert.equal(streamedCharacters, 66 * 500 + 2, `the client must receive every character, saw ${streamedCharacters}`);
    assert.ok(streamedCharacters > 8_192 * 4, "the payload must stay past the backstop that cut the real call");

    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim()) as Record<string, unknown>;
    assert.equal(audit.outputAllowance, PROPOSAL_ALLOWANCE, "the proposal path is priced and enforced at its rule");
    assert.equal(audit.systemCategory, "router");
    assert.equal(audit.outputCap, null, "a stream inside its allowance must not be recorded as capped");
    // System scope books into the system ledger, not a Ticket. This is the half that was missing on the plane:
    // a capped stream reached this point with usage null, tripping the fuse instead of settling.
    assert.equal((audit.usage as { total: number }).total, 13_147);
    const records = store.listSystemUsageRecords(10);
    assert.equal(records.length, 1, "the completed call must leave exactly one system usage record");
    assert.equal(records[0]?.category, "router");
    assert.equal(records[0]?.total, 13_147);
    assert.equal(store.getSystemBudgetUsage().byCategory.router, 13_147);
    assert.equal(store.getFeatureFlags().persistentRouter, true,
      "a completed call must not trip the fuse that switches the Router off");
  });

  it("leaves the Source evaluator on its own ask rather than the proposal rule", async () => {
    // The 2026-12-02 correction. Event classification also runs as role=Router, under category source_router,
    // and asks 1,600. A role-wide floor would have priced each of those at the proposal allowance - roughly
    // five times the reservation, against a 100,000 token daily system budget - which is exactly how a guard
    // meant to unblock one path quietly starves another.
    const { store, token, url, auditFile } = await fixture(true, 4, undefined, "normal", {}, "Router", "source_router");
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "classify this event" }], max_tokens: 1_600 }),
    });
    await response.text();
    const audit = JSON.parse(readFileSync(auditFile, "utf8").trim()) as Record<string, unknown>;
    assert.equal(audit.outputAllowance, 1_600, "the classification path keeps following its own request");
    assert.equal(audit.outputCap, null);
    assert.equal((audit.reservationEstimate as number) < 20_000, true, "and stays a small reservation");
    assert.equal(store.listSystemUsageRecords(10)[0]?.category, "source_router");
  });
});

  it("releases a capped assistant call without switching the Router off, and keeps the fuse for every other category", async () => {
    // Project owner ruling of 2026-12-13: the assistant's budget is the shared one, and a failed assistant
    // call must not take the Router down with it. The same cut under any other category still trips the fuse.
    const delta = "q".repeat(1_000);
    const events = Array.from({ length: 30 }, () => `data: {"choices":[{"delta":{"reasoning_content":"${delta}"}}]}\n\n`);
    // No usage frame at all, so only the character backstop can end this call, and a cut stream has no usage.
    const rawSse = `${events.join("")}data: [DONE]\n\n`;
    const cut = async (category: string) => {
      const { store, token, url, auditFile } = await fixture(true, 0, rawSse, "normal", {}, "Router", category);
      store.setFeatureFlag("persistentRouter", true);
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "answer please" }], max_tokens: 8 }),
      });
      await response.text();
      const audit = JSON.parse(readFileSync(auditFile, "utf8").trim()) as Record<string, unknown>;
      return { store, audit };
    };

    const assistant = await cut("assistant");
    assert.equal((assistant.audit.outputCap as { triggered: boolean }).triggered, true, "the call must have been cut");
    assert.equal(assistant.audit.systemCategory, "assistant");
    assert.equal(assistant.store.getFeatureFlags().persistentRouter, true,
      "a capped assistant call must not switch the Router off");
    assert.equal(assistant.store.getSystemBudgetFault(), null, "no budget fault may be recorded for it");
    // Truthful accounting is unchanged: the spend that left no usage event is still listed as uncaptured.
    const uncaptured = assistant.store.getBudgetLedger().uncapturedCalls;
    assert.equal(uncaptured.length, 1);
    assert.equal(uncaptured[0]?.category, "assistant");
    assert.equal(uncaptured[0]?.capReason, "character_backstop");
    assert.equal(uncaptured[0]?.tokens, null, "no token figure may be invented");
    assert.equal(assistant.store.getSystemBudgetUsage().daily.reserved, 0, "its reservation is released");

    const other = await cut("source_router");
    assert.equal((other.audit.outputCap as { triggered: boolean }).triggered, true);
    assert.equal(other.store.getFeatureFlags().persistentRouter, false,
      "the exception is the assistant's alone: another category reporting no usage still trips the fuse");
  });
