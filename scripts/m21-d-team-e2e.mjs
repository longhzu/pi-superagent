import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const baseUrl = process.env.PI_SUPERAGENT_PANEL_URL ?? "http://127.0.0.1:4333";
const fixturePointer = path.join(root, ".real-panel-fixture-current");
const fixtureDirectory = process.env.PI_SUPERAGENT_REAL_FIXTURE
  ?? (existsSync(fixturePointer) ? readFileSync(fixturePointer, "utf8").trim() : "");
const bootstrapFile = process.env.PI_SUPERAGENT_BOOTSTRAP_FILE
  ?? (fixtureDirectory ? path.join(fixtureDirectory, "var", "control", "panel", "bootstrap.secret") : "");
if (!bootstrapFile || !existsSync(bootstrapFile)) throw new Error("PI_SUPERAGENT_BOOTSTRAP_FILE is required.");
const artifacts = path.resolve(
  process.env.PI_SUPERAGENT_PANEL_ARTIFACTS
    ?? path.join(root, "artifacts", "deploy-20261121", "m21-d-pi-lead-e2e"),
);
const timeoutMs = Number(process.env.PI_SUPERAGENT_TEAM_E2E_TIMEOUT_MS ?? 900_000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 30_000) throw new Error("Team E2E timeout must be at least 30000 ms.");
mkdirSync(artifacts, { recursive: true });

const terminalStates = new Set([
  "DELIVERED", "FAILED", "CANCELLED", "PARTIAL", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED", "INTERRUPTED",
]);
const safeError = (error) => String(error instanceof Error ? error.message : error)
  .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
  .slice(0, 4000);

class PanelClient {
  cookie = "";
  csrf = "";

  async login(secret) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ secret }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`Panel login failed with HTTP ${response.status}: ${safeError(body.message ?? body.error)}`);
    const setCookie = response.headers.get("set-cookie") ?? "";
    if (!setCookie || typeof body.csrf !== "string") throw new Error("Panel login did not return a session.");
    this.cookie = setCookie.split(";")[0];
    this.csrf = body.csrf;
  }

  async request(method, pathname, payload) {
    const headers = { cookie: this.cookie, "x-superagent-protocol": "0.2" };
    if (!["GET", "HEAD"].includes(method)) {
      headers.origin = baseUrl;
      headers["x-csrf-token"] = this.csrf;
    }
    if (payload !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { text };
    }
    if (!response.ok) {
      throw new Error(`${method} ${pathname} failed with HTTP ${response.status}: ${safeError(body?.message ?? body?.error ?? text)}`);
    }
    return body;
  }
}

async function waitFor(action, label, timeout = timeoutMs, intervalMs = 1_000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await action();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`${label} timed out after ${timeout} ms${lastError ? `: ${safeError(lastError)}` : ""}`);
}

function safeTestApproval(action) {
  const text = `${action.toolName ?? ""}\n${action.summary ?? ""}`;
  return /^(?:powershell|bash)$/i.test(action.toolName ?? "")
    && /node(?:\.exe)?"?.{0,20}\s+--test/i.test(text)
    && !/(?:https?:|curl\b|wget\b|git\s+(?:push|commit|add|reset|checkout)\b|npm\s+(?:install|publish)\b)/i.test(text);
}

const report = {
  schemaVersion: "0.1",
  stage: "M2.1-D",
  kind: "PI_LEAD_REAL_TEAMPLAN_E2E",
  status: "INCOMPLETE",
  simulated: false,
  baseUrl,
  startedAt: new Date().toISOString(),
  timeoutMs,
  flags: {},
  ticketId: null,
  transitions: [],
  clarifications: [],
  pendingActions: [],
  teamPlan: null,
  rootAgent: null,
  delivery: null,
  error: null,
  artifacts,
};
const panel = new PanelClient();

try {
  await panel.login(readFileSync(bootstrapFile, "utf8").trim());
  for (const feature of [
    "persistentRouter", "mailbox", "outboxSkeleton", "dynamicSubagents", "multiWorker", "teamOrchestrator",
  ]) {
    const result = await panel.request("POST", `/api/features/${feature}`, { enabled: true });
    report.flags = result.features;
  }
  assert.equal(report.flags.teamOrchestrator, true);
  assert.equal(report.flags.dynamicSubagents, true);

  const settings = await panel.request("GET", "/api/settings");
  const verifiedProfiles = settings.executors.profiles.filter((profile) => profile.status === "VERIFIED");
  assert.ok(verifiedProfiles.some((profile) => profile.profileId === "pi-legacy-worker"));
  assert.equal(verifiedProfiles.some((profile) => profile.executorKind !== "pi"), false);

  const submitted = await panel.request("POST", "/api/tasks", {
    projectId: "panel-demo",
    requestText: [
      "请完成一个边界明确的中文工程任务：只修改 src/calc.js 和 test/calc.test.js。",
      "在 src/calc.js 增加命名导出 subtract(a, b)，返回 a - b，保持与 add 相同风格。",
      "在 test/calc.test.js 增加名为 subtract 的 node:test 用例，覆盖正数、负数和零。",
      "allowedRoots 只能是 src 和 test，commandIds 只选择 node-test。",
      "不要修改其他文件，不要 commit、push、部署、读取凭据或访问生产。",
      "不要在实现前追问；提案的 ambiguities 必须为空数组。",
      "Pi Lead 不要先读取或枚举文件；直接依据本需求和已批准契约提交 TeamPlan。",
      "submit_team_plan 返回后必须立即结束当前轮，不要在步骤运行期间轮询 team_status 或 agent_status。",
      "执行阶段必须使用持久 TeamPlan：一个 write 实现步骤，再有一个 read_only 审查或验证步骤依赖它。",
      "所有 TeamStep 只能使用清单中 VERIFIED 的 pi profile；完成所有必需步骤后再请求 finalization。",
    ].join(" "),
  });
  const ticketId = submitted.ticket.id;
  report.ticketId = ticketId;

  let clarificationRounds = 0;
  const ready = await waitFor(async () => {
    const detail = await panel.request("GET", `/api/tasks/${ticketId}`);
    if (["FAILED", "CANCELLED", "INTERRUPTED"].includes(detail.ticket.state)) {
      throw new Error(`Ticket stopped before approval: ${detail.ticket.state}: ${detail.ticket.failureReason ?? "unknown"}`);
    }
    if (detail.ticket.state === "NEEDS_CLARIFICATION") {
      if (clarificationRounds >= 2) throw new Error("Router still requires clarification after two answers.");
      clarificationRounds += 1;
      const answer = [
        "这是隔离验收任务。严格只改 src/calc.js 和 test/calc.test.js。",
        "subtract(a, b) 使用 `export function subtract(a, b) { return a - b; }`。",
        "测试使用 node:test，覆盖正数、负数和零。",
        "不要追加其他范围，不要继续追问，直接给出 ambiguities 为空的 proposal。",
      ].join(" ");
      report.clarifications.push({ round: clarificationRounds, questions: detail.ticket.proposal?.ambiguities ?? [] });
      await panel.request("POST", `/api/tasks/${ticketId}/clarify`, { answer });
      return null;
    }
    return detail.ticket.state === "AWAITING_CONFIRMATION" ? detail : null;
  }, "real Router proposal", Math.min(timeoutMs, 300_000), 500);

  const proposal = ready.ticket.proposal;
  assert.ok(proposal, "Router proposal is missing.");
  assert.deepEqual([...proposal.allowedRoots].sort(), ["src", "test"]);
  assert.ok(proposal.commandIds.includes("node-test"), "Router proposal omitted node-test.");
  await panel.request("POST", `/api/tasks/${ticketId}/approve`, proposal);

  let lastState = null;
  const deadline = Date.now() + timeoutMs;
  let detail = null;
  while (Date.now() < deadline) {
    const pendingResult = await panel.request("GET", "/api/pending-actions");
    const pending = (pendingResult.actions ?? []).filter((action) =>
      action.ticketId === ticketId && action.state === "PENDING");
    for (const action of pending) {
      const approved = safeTestApproval(action);
      await panel.request("POST", `/api/pending-actions/${encodeURIComponent(action.id)}`, {
        decision: approved ? "APPROVED" : "DENIED",
      });
      report.pendingActions.push({
        id: action.id,
        toolName: action.toolName,
        summary: action.summary,
        decision: approved ? "APPROVED" : "DENIED",
      });
    }

    detail = await panel.request("GET", `/api/tasks/${ticketId}`);
    if (detail.ticket.state !== lastState) {
      lastState = detail.ticket.state;
      report.transitions.push({ state: lastState, at: new Date().toISOString() });
    }
    if (terminalStates.has(detail.ticket.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  assert.ok(detail, "Ticket detail was not observed.");
  assert.ok(terminalStates.has(detail.ticket.state), `Ticket did not reach a terminal state: ${detail.ticket.state}`);

  const rootAgent = detail.agentNodes.find((agent) => agent.parentAgentId === null);
  const teamPlan = detail.teamPlans.at(-1);
  assert.ok(rootAgent, "Root AgentNode is missing.");
  assert.ok(teamPlan, "Persisted TeamPlan is missing.");
  report.rootAgent = {
    id: rootAgent.id,
    role: rootAgent.role,
    mode: rootAgent.mode,
    executor: rootAgent.executor,
    profileId: rootAgent.profileId,
    selfCapabilities: rootAgent.selfCapabilities,
    delegationCapabilities: rootAgent.delegationCapabilities,
    capabilityHash: rootAgent.capabilityHash,
  };
  report.teamPlan = {
    id: teamPlan.id,
    state: teamPlan.state,
    planDigest: teamPlan.planDigest,
    repairRound: teamPlan.repairRound,
    maxRepairRounds: teamPlan.maxRepairRounds,
    steps: teamPlan.steps.map((step) => ({
      key: step.key,
      executor: step.executor,
      profileId: step.profileId,
      profileStatus: step.profile.status,
      resolvedModelId: step.profile.resolvedModelId,
      mode: step.mode,
      purpose: step.purpose,
      required: step.required,
      dependsOn: step.dependsOn,
      state: step.state,
      attempt: step.attempt,
      candidateDigest: step.candidateDigest,
      resultDigest: step.resultDigest,
    })),
    executorRuns: detail.executorRuns
      .filter((run) => run.planId === teamPlan.id)
      .map((run) => ({
        stepId: run.stepId,
        attempt: run.attempt,
        executor: run.executor,
        profileId: run.profileId,
        state: run.state,
        inputCandidateDigest: run.inputCandidateDigest,
        outputCandidateDigest: run.outputCandidateDigest,
        resultDigest: run.resultDigest,
      })),
  };
  report.delivery = {
    state: detail.ticket.state,
    failureReason: detail.ticket.failureReason,
    changedFiles: detail.changedFiles,
    checkRuns: detail.checkRuns.map((run) => ({
      commandId: run.commandId,
      status: run.status,
      exitCode: run.exitCode,
      finalHead: run.finalHead,
    })),
    evidence: detail.evidence.map((item) => ({ kind: item.kind, sha256: item.sha256, valid: item.valid })),
    usageRecords: detail.usageRecords.length,
    simulatedUsageRecords: detail.usageRecords.filter((record) => record.simulated).length,
  };

  assert.equal(rootAgent.role, "coordinator");
  assert.equal(rootAgent.mode, "read_only");
  assert.ok(rootAgent.selfCapabilities.includes("team:plan"));
  assert.equal(rootAgent.selfCapabilities.includes("workspace:write"), false);
  assert.equal(rootAgent.selfCapabilities.includes("command:run"), false);
  assert.ok(rootAgent.delegationCapabilities.includes("workspace:write"));
  assert.equal(teamPlan.state, "SUCCEEDED");
  assert.ok(teamPlan.steps.every((step) => step.executor === "pi"));
  assert.ok(teamPlan.steps.every((step) => step.profile.status === "VERIFIED"));
  assert.ok(teamPlan.steps.every((step) => step.profile.metered));
  assert.ok(teamPlan.steps.every((step) => step.required ? step.state === "SUCCEEDED" : true));
  assert.ok(teamPlan.steps.every((step) => step.candidateDigest && step.resultDigest));
  assert.ok(detail.executorRuns.filter((run) => run.planId === teamPlan.id).length >= teamPlan.steps.length);
  assert.equal(detail.ticket.state, "DELIVERED");
  assert.ok(detail.checkRuns.length > 0);
  assert.ok(detail.checkRuns.every((run) => run.status === "PASS"));
  assert.ok(detail.evidence.length > 0);
  assert.ok(detail.evidence.every((item) => item.valid));
  assert.ok(detail.changedFiles.includes("src/calc.js"));
  assert.ok(detail.changedFiles.includes("test/calc.test.js"));
  assert.ok(detail.usageRecords.some((record) => !record.simulated));
  assert.equal(detail.usageRecords.some((record) => record.simulated), false);

  report.status = "PI_LEAD_TEAMPLAN_REAL_E2E_PASS";
  report.completedAt = new Date().toISOString();
} catch (error) {
  report.error = safeError(error);
  report.completedAt = new Date().toISOString();
} finally {
  const reportPath = path.join(artifacts, "m21-d-pi-lead-team-e2e.json");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({
    status: report.status,
    ticketId: report.ticketId,
    transitions: report.transitions,
    teamPlanState: report.teamPlan?.state ?? null,
    teamSteps: report.teamPlan?.steps ?? [],
    deliveryState: report.delivery?.state ?? null,
    error: report.error,
    reportPath,
  }));
}

if (report.status !== "PI_LEAD_TEAMPLAN_REAL_E2E_PASS") process.exitCode = 1;
