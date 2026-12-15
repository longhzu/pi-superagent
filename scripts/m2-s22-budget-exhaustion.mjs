import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidateIdentity } from "./m4-gate-runner.mjs";
import { runDirectory } from "./harness-env.mjs";
const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const runId = process.env.PI_SUPERAGENT_S22_RUN_ID
  ?? `m2-s22-real-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
const runRoot = runDirectory({
  env: process.env,
  label: "m2-s22-budget-exhaustion",
  variable: "PI_SUPERAGENT_S22_RUN_DIR",
  companions: ["PI_SUPERAGENT_S22_RUN_ID"],
  fallback: () => path.join(tmpdir(), "psa-s22", runId.slice(-12)),
});
const resultPath = path.join(runRoot, "s22-budget-exhaustion-result.json");
// Hoisted out of main() so the failure path can include it. A FAIL that carries only a stack trace is how
// "expected 3 real usage records, got 1" reads like a fence defect when it may be one call that never got an
// HTTP response; the per-call status is what tells those two stories apart.
const calls = [];
// Recursive mkdir through a Windows junction can fail with ENOENT; publish via the resolved real path.
const publishedResultPath = path.join(realpathSync(productRoot), "artifacts", "candidate-m2", runId, path.basename(resultPath));
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "";
// The gate measures descendant budget accounting, which is model-agnostic. Naming one model in the
// source meant the run died with "this token has no access to model ..." whenever that grant expired,
// so the name now comes from PI_SUPERAGENT_MODEL exactly like the broker's authoritative model row.
const acceptanceModel = process.env.PI_SUPERAGENT_MODEL?.trim() || "deepseek-v4.1-flash";
const upstreamTimeoutMs = Number(process.env.PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS ?? 180_000);
const WORKER_ROLE_LIMIT = 150_000;
const TARGET_TOTAL = 153_000;

function safeMessage(value) {
  return String(value)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 4000);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

async function importProduct(relativePath) {
  const target = path.join(productRoot, relativePath);
  if (!existsSync(target)) throw new Error(`Built product file is missing: ${target}. Run npm run build.`);
  return await import(pathToFileURL(target).href);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, description, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${safeMessage(lastError?.message ?? lastError)}` : ""}.`);
}

async function postSse(port, token, pathname, body, timeoutMs) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { text: text.slice(0, 2000) }; }
  return { status: response.status, body: parsed, text };
}

// Deterministic dense-CJK padding: random ideographs tokenize near 1 token/char, well above the
// divide-by-three estimate the broker used before calibration was introduced, so real usage exhausts the
// fence. The padding sizes were chosen against that old estimator and have NOT been re-tuned here: after
// calibration the broker reserves far more per request, so the first real run of this harness must
// re-establish how much padding is needed to reach the fence. That is recorded as outstanding work rather
// than silently retuned, because adjusting the load until a gate passes is the same error as adjusting the
// assertion.
function makeFiller(chars, seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const parts = [];
  let remaining = chars;
  while (remaining > 0) {
    const batch = Math.min(remaining, 4096);
    let chunk = "";
    for (let i = 0; i < batch; i += 1) chunk += String.fromCharCode(0x4E00 + Math.floor(next() * (0x9FA5 - 0x4E00)));
    parts.push(chunk);
    remaining -= batch;
  }
  return parts.join("");
}

function createParentFixture({ Store, createMandate, databasePath }) {
  const store = new Store(databasePath);
  store.setFeatureFlag("dynamicSubagents", true);
  const event = {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: "m2-s22",
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Drive descendant Worker usage to the shared Mandate limit with real model calls.",
    metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const proposal = {
    goal: event.requestText,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: [],
    acceptance: [{ id: "A1", text: "Descendant usage fences the parent Mandate", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Create descendants", "Consume Worker budget with real upstream calls", "Verify the closed fence"],
  };
  store.saveProposal(ticket.id, proposal);
  const contract = {
    schemaVersion: "0.1",
    ticketId: ticket.id,
    projectId: "m2-s22",
    goal: proposal.goal,
    audience: proposal.audience,
    includedScope: proposal.includedScope,
    excludedScope: proposal.excludedScope,
    allowedRoots: proposal.allowedRoots,
    commands: [],
    acceptance: proposal.acceptance,
    baseCommit: "a".repeat(40),
    policyVersion: "m2-s22-v1",
    budget: {
      activeMinutes: 30,
      repairRounds: 3,
      tokenLimit: 200_000,
      roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 },
    },
    model: { provider: "upstream", name: acceptanceModel },
    remoteWrite: false,
    productionAccess: false,
  };
  const mandate = createMandate({
    mandateId: randomUUID(),
    contract,
    confirmedBy: "Administrator",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
  store.openBudgetSegment(ticket.id, assignment.id);
  store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.updateAssignment(assignment.id, { state: "RUNNING" });

  const root = store.createAgentNode({
    ticketId: ticket.id,
    parentAgentId: null,
    parentAssignmentId: assignment.id,
    workerSlot: "worker-1",
    mode: "write",
    depth: 0,
    leaseGeneration: assignment.leaseGeneration,
    goal: "Own descendant usage.",
    allowedRoots: ["src"],
  });
  store.updateAgentNode(root.id, { state: "RUNNING" });
  const child = store.createAgentNode({
    ticketId: ticket.id,
    parentAgentId: root.id,
    parentAssignmentId: assignment.id,
    workerSlot: "worker-2",
    mode: "read_only",
    depth: 1,
    leaseGeneration: assignment.leaseGeneration,
    goal: "Fan out three budget probes.",
    allowedRoots: ["src"],
  });
  store.updateAgentNode(child.id, { state: "RUNNING" });
  const grandchildren = ["worker-3", "worker-4", "worker-5"].map((workerSlot, index) => {
    const node = store.createAgentNode({
      ticketId: ticket.id,
      parentAgentId: child.id,
      parentAssignmentId: assignment.id,
      workerSlot,
      mode: "read_only",
      depth: 2,
      leaseGeneration: assignment.leaseGeneration,
      goal: `Consume grandchild Worker budget ${index + 1} with real upstream usage.`,
      allowedRoots: ["src"],
    });
    store.updateAgentNode(node.id, { state: "RUNNING" });
    return node;
  });
  return { store, ticket, mandate, assignment, root, child, grandchildren };
}

async function main() {
  if (!authFile || !existsSync(authFile)) {
    throw new Error("PI_SUPERAGENT_AUTH_FILE must point to the real Administrator upstream credential for this real-upstream acceptance.");
  }
  if (existsSync(runRoot)) rmSync(runRoot, { recursive: true, force: true });
  mkdirSync(runRoot, { recursive: true });
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const { ModelBroker } = await importProduct("apps/server/dist/broker/model-broker.js");
  // The same estimator the broker uses, so the reservation this harness records cannot drift from the one
  // the broker actually made. It used to spell out `body.length / 3`, which became a stale copy the moment
  // the estimator was calibrated.
  const { estimateRequestTokens } = await importProduct("apps/server/dist/domain/policy.js");
  const fixture = createParentFixture({
    Store,
    createMandate: contracts.createMandate,
    databasePath: path.join(runRoot, "control.db"),
  });
  let broker = null;
  let delegateCalls = 0;
  let exhaustionViaReservation = false;
  let lastRejectedEstimate = 0;
  let tokensPerChar = null;
  let tokenCapPerCall = 48_000;
  try {
    broker = new ModelBroker({
      store: fixture.store,
      authFile,
      auditFile: path.join(runRoot, "model-usage.jsonl"),
      host: "127.0.0.1",
      port: 0,
      upstreamTimeoutMs,
    });
    broker.setAgentRuntime({
      delegate: async () => {
        delegateCalls += 1;
        throw new Error("Delegate must be fenced after budget exhaustion.");
      },
      statusFor: async () => { throw new Error("Status is not part of this probe."); },
      cancel: async () => ({ agentNodeIds: [] }),
      startJob: async () => { throw new Error("Jobs are not part of this probe."); },
      jobStatusFor: async () => { throw new Error("Jobs are not part of this probe."); },
      stopOwnedJob: async () => { throw new Error("Jobs are not part of this probe."); },
    });
    await broker.start();

    const tokens = fixture.grandchildren.map((agent) => broker.issueToken({
      ticketId: fixture.ticket.id,
      mandateId: fixture.mandate.mandateId,
      assignmentId: fixture.assignment.id,
      agentNodeId: agent.id,
      leaseGeneration: fixture.assignment.leaseGeneration,
      role: "Worker",
      ttlMs: 30 * 60_000,
    }).token);
    const usageRecords = () => fixture.store.listUsage(fixture.ticket.id);
    const workerTotal = () => usageRecords().filter((record) => record.role === "Worker").reduce((sum, record) => sum + record.total, 0);

    async function sendCall(agentIndex, fillerChars) {
      const content = `Tokenizer density probe. Ignore the padding text below and reply with exactly: OK\n${makeFiller(fillerChars, 0x5222 + fillerChars)}`;
      const payload = { model: "must-be-overridden", messages: [{ role: "user", content }], max_tokens: 32 };
      const requestBody = JSON.stringify(payload);
      // The estimate the broker will actually reserve, taken from the same function it uses. This harness
      // used to reproduce `body.length / 3` locally, which was a fifth copy of the estimator and would have
      // recorded a figure the broker no longer computes.
      const estimate = estimateRequestTokens({
        bodyCharacters: requestBody.length,
        requestedMaxTokens: 32,
        // The contract binds exactly this name and the broker overrides whatever the caller sent, so this is
        // the same string the real reservation was priced against.
        model: acceptanceModel,
      });
      const before = usageRecords().length;
      const response = await postSse(broker.port, tokens[agentIndex], "/v1/chat/completions", payload, upstreamTimeoutMs + 30_000);
      const record = {
        agentNodeId: fixture.grandchildren[agentIndex].id,
        fillerChars,
        reservationEstimate: estimate,
        status: response.status,
      };
      if (response.status === 200) {
        await waitFor(() => usageRecords().length > before, "real usage settlement", 15_000, 100);
        const latest = usageRecords().at(-1);
        record.usage = { input: latest.input, output: latest.output, cacheRead: latest.cacheRead, total: latest.total };
        record.settledWorkerTotal = workerTotal();
        // Prompt tokens charged for this request, cached reads included. Reading only `input` let a response
        // whose prompt arrived mostly as cacheRead (9,984 cached against 557 fresh in the 2026-11-27 run)
        // measure the density at 0.2 tokens per character instead of 1.75, and the probe's own floor then hid
        // it: the next call was sized at 200,000 characters, its reservation blew the limit, and the gate
        // failed for having too few calls rather than for the thing it means to test. Cached input was still
        // billed and still spent the budget, so it belongs in the rate.
        const promptTokens = (latest.input ?? 0) + (latest.cacheRead ?? 0) + (latest.cacheWrite ?? 0);
        const measured = Math.max(0.2, (promptTokens - 40) / fillerChars);
        tokensPerChar = tokensPerChar === null ? measured : tokensPerChar * 0.4 + measured * 0.6;
        record.tokensPerCharEstimate = Number(tokensPerChar.toFixed(4));
      } else {
        record.error = response.body;
      }
      calls.push(record);
      return record;
    }

    // Calibration probe: measure real tokenizer density before sizing the exhaustion calls.
    const probe = await sendCall(0, 6_000);
    if (probe.status !== 200) {
      throw new Error(`Real calibration probe failed: ${safeMessage(JSON.stringify(probe.error ?? probe))}`);
    }

    // A measured density outside this band means the probe was misread, not that the model changed: the whole
    // plan below scales by 1/tokensPerChar, so a poisoned value silently rewrites the workload instead of the
    // measurement. Failing here says which components were seen instead of letting the gate trip on its own
    // sizing later. Historical readings for this model: 1.7521 recorded on 2026-11-21, 1.7469-1.7502 on
    // 2026-11-27.
    if (!(tokensPerChar >= 0.5 && tokensPerChar <= 8)) {
      throw new Error(
        `Calibration produced an implausible density of ${tokensPerChar} tokens per character from probe `
        + `components ${JSON.stringify(probe.usage)} over ${6_000} filler characters; refusing to size the `
        + "exhaustion calls from it.",
      );
    }

    let nextAgent = 1;
    for (let iteration = 0; iteration < 16; iteration += 1) {
      if (fixture.store.getTask(fixture.ticket.id).state === "BUDGET_EXHAUSTED") break;
      const settled = workerTotal();
      const headroom = WORKER_ROLE_LIMIT - settled;
      let fillerChars;
      if (headroom <= 96) {
        fillerChars = 2_000; // The reservation itself must fence this call.
      } else {
        const charsForRemaining = Math.ceil((TARGET_TOTAL - settled) / tokensPerChar);
        const charsForCap = Math.floor(tokenCapPerCall / tokensPerChar);
        const charsForReservation = Math.max(0, (headroom - 64) * 3);
        fillerChars = Math.max(2_000, Math.min(charsForRemaining, charsForCap, charsForReservation, 200_000));
      }
      const record = await sendCall(nextAgent % 3, fillerChars);
      nextAgent += 1;
      if (record.status === 429 && record.error?.error === "token_budget_exhausted") {
        exhaustionViaReservation = true;
        lastRejectedEstimate = record.reservationEstimate;
        break;
      }
      if (record.status === 400 && /context|token|length/i.test(JSON.stringify(record.error ?? {})) && tokenCapPerCall > 8_000) {
        tokenCapPerCall = Math.max(8_000, Math.floor(tokenCapPerCall / 2));
        continue;
      }
      if (record.status === 429 || record.status >= 500) {
        await sleep(5_000); // Upstream rate limit or transient failure; retry the real call.
        continue;
      }
      if (record.status !== 200) {
        throw new Error(`Real upstream call failed: ${safeMessage(JSON.stringify(record.error ?? record))}`);
      }
    }

    const exhausted = await waitFor(
      () => {
        const task = fixture.store.getTask(fixture.ticket.id);
        return task.state === "BUDGET_EXHAUSTED" ? task : null;
      },
      "real shared Mandate budget exhaustion",
      15_000,
      200,
    );
    const records = usageRecords();
    const settledTotal = records.reduce((sum, record) => sum + record.total, 0);
    assert.ok(records.length >= 3, `expected at least 3 real usage records, got ${records.length}`);
    assert.equal(records.every((record) => record.simulated === false), true, "every usage record must be real");
    assert.equal(records.every(
      (record) => record.mandateId === fixture.mandate.mandateId && record.assignmentId === fixture.assignment.id,
    ), true, "usage must stay bound to the Mandate and assignment");
    const usedAgents = new Set(records.map((record) => record.agentNodeId));
    for (const id of usedAgents) {
      assert.ok(fixture.grandchildren.some((agent) => agent.id === id), "usage must belong to a grandchild Worker");
    }
    assert.equal(usedAgents.size, 3, "all three grandchild Workers must consume real budget");
    if (exhaustionViaReservation) {
      assert.ok(settledTotal + lastRejectedEstimate > WORKER_ROLE_LIMIT, "rejected reservation must cross the real Worker limit");
    } else {
      assert.ok(settledTotal >= WORKER_ROLE_LIMIT, `real settled usage must reach the Worker limit, got ${settledTotal}`);
    }
    assert.equal(exhausted.usage.tokens.total, settledTotal);

    const agentCountBeforeFence = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE ticket_id=?",
    ).get(fixture.ticket.id).count);
    const fencedModelCall = await postSse(broker.port, tokens[0], "/v1/chat/completions", {
      messages: [{ role: "user", content: "this call must not reach the upstream" }],
      max_tokens: 1,
    }, 15_000);
    assert.equal(fencedModelCall.status, 409, JSON.stringify(fencedModelCall.body));
    assert.match(JSON.stringify(fencedModelCall.body), /BUDGET_FENCE_STATE_BUDGET_EXHAUSTED/);

    const fencedDelegation = await postSse(broker.port, tokens[0], "/v1/agents/delegate", {
      goal: "A sixth AgentNode must not be created after budget exhaustion.",
      mode: "read_only",
    }, 15_000);
    assert.equal(fencedDelegation.status, 409, JSON.stringify(fencedDelegation.body));
    assert.match(JSON.stringify(fencedDelegation.body), /BUDGET_FENCE_STATE_BUDGET_EXHAUSTED/);
    assert.equal(delegateCalls, 0);
    const agentCountAfterFence = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE ticket_id=?",
    ).get(fixture.ticket.id).count);
    assert.equal(agentCountAfterFence, agentCountBeforeFence);
    assert.equal(agentCountAfterFence, 5);
    assert.equal(Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM usage_reservations WHERE ticket_id=?",
    ).get(fixture.ticket.id).count), 0);

    const auditLines = readFileSync(path.join(runRoot, "model-usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const realCompleted = auditLines.filter((line) => line.status === 200 && line.completed);
    assert.ok(realCompleted.length >= 3, "audit must contain the real completed upstream calls");
    assert.equal(realCompleted.every(
      (line) => line.simulated === false && line.usage && line.usage.total > 0 && typeof line.stream?.responseId === "string" && line.stream.responseId.length > 0,
    ), true, "every completed call must carry real upstream usage and a real response id");

    const result = {
      schemaVersion: "0.1",
      collectedAt: new Date().toISOString(),
      candidate: candidateIdentity(productRoot),
      host: hostname(),
      runId,
      checkId: "S22-REAL-BUDGET-EXHAUSTION",
      status: "PASS",
      model: acceptanceModel,
      evidenceKind: "real_upstream_broker_budget_exhaustion",
      simulatedModel: false,
      modelExecuted: true,
      paidModelTest: true,
      realSqlite: true,
      realBrokerHttp: true,
      realUpstream: true,
      budgetFaultInjection: false,
      ticketId: fixture.ticket.id,
      mandateId: fixture.mandate.mandateId,
      assignmentId: fixture.assignment.id,
      rootAgentNodeId: fixture.root.id,
      childAgentNodeId: fixture.child.id,
      grandchildAgentNodeIds: fixture.grandchildren.map((agent) => agent.id),
      workerTokenLimit: WORKER_ROLE_LIMIT,
      exhaustionPath: exhaustionViaReservation ? "reservation_rejection" : "real_usage_settlement",
      calibration: { probeFillerChars: 6_000, tokensPerCharEstimate: tokensPerChar, tokenCapPerCall },
      realCalls: calls,
      usage: {
        ticketTotal: exhausted.usage.tokens.total,
        settledWorkerTotal: workerTotal(),
        records,
        usageByGrandchild: fixture.grandchildren.map((agent) => ({
          agentNodeId: agent.id,
          usage: fixture.store.getAgentNodeUsage(fixture.ticket.id, agent.id),
        })),
      },
      upstreamAudit: {
        requestCount: auditLines.length,
        completed200: realCompleted.length,
        totalTokens: realCompleted.reduce((sum, line) => sum + line.usage.total, 0),
        responseIds: realCompleted.map((line) => line.stream.responseId),
      },
      afterExhaustion: {
        ticketState: fixture.store.getTask(fixture.ticket.id).state,
        failureReason: fixture.store.getTask(fixture.ticket.id).failureReason,
        modelCallStatus: fencedModelCall.status,
        delegationStatus: fencedDelegation.status,
        runtimeDelegateCalls: delegateCalls,
        reservationsRemaining: 0,
        agentNodeCountBeforeFence: agentCountBeforeFence,
        agentNodeCountAfterFence: agentCountAfterFence,
      },
      notes: [
        "Every model call went through the production ModelBroker to the real upstream upstream with the Administrator credential; nothing was simulated.",
        "Dense-CJK padding sized by a real calibration probe made actual input tokens exceed the broker's conservative reservation estimate.",
        "Real settled usage (or the real reservation rejection) crossed the shared 150,000 Worker role reservation and closed the Mandate fence.",
        "The post-exhaustion model call and delegation were both rejected with BUDGET_FENCE_STATE_BUDGET_EXHAUSTED before reaching the upstream or runtime.",
      ],
    };
    writeJson(resultPath, result);
    writeJson(publishedResultPath, result);
    writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
    writeFileSync(`${publishedResultPath}.sha256`, `${sha256File(publishedResultPath)}\n`);
    console.log(JSON.stringify({
      status: result.status,
      runId,
      resultPath,
      resultSha256: sha256File(resultPath),
      ticketState: result.afterExhaustion.ticketState,
      exhaustionPath: result.exhaustionPath,
      settledWorkerTotal: result.usage.settledWorkerTotal,
      realUpstreamCalls: result.upstreamAudit.completed200,
      totalRealTokens: result.upstreamAudit.totalTokens,
    }, null, 2));
  } finally {
    try { if (broker) await broker.stop(); } catch { /* Preserve probe evidence. */ }
    try { fixture.store.close(); } catch { /* Preserve probe evidence. */ }
  }
}

main().catch((error) => {
  mkdirSync(runRoot, { recursive: true });
  const failure = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    candidate: candidateIdentity(productRoot),
    host: hostname(),
    runId,
    checkId: "S22-REAL-BUDGET-EXHAUSTION",
    status: "FAIL",
    realCalls: calls,
    realUpstreamCalls: calls.filter((call) => call.status === 200).length,
    error: safeMessage(error?.stack ?? error),
  };
  writeJson(resultPath, failure);
  writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
  console.error(JSON.stringify({ status: "FAIL", runId, resultPath, error: failure.error }, null, 2));
  process.exitCode = 1;
});
