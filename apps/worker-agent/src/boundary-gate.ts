import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { evaluateToolCall, loadGateContext, type GateContext, type GateDecision } from "./gate.js";

const brokerAccess = {
  token: process.env.PI_SUPERAGENT_BROKER_TOKEN,
  port: process.env.PI_SUPERAGENT_BROKER_PORT,
};
const agentNodeId = process.env.PI_SUPERAGENT_AGENT_NODE_ID ?? null;
const agentMode = process.env.PI_SUPERAGENT_AGENT_MODE ?? "worker";
const agentRole = process.env.PI_SUPERAGENT_AGENT_ROLE ?? "standard";
// Keep the short-lived lease credential in the gate closure. Tool descendants
// inherit the process environment, so it must not remain visible there.
delete process.env.PI_SUPERAGENT_BROKER_TOKEN;
delete process.env.PI_SUPERAGENT_BROKER_PORT;

async function brokerTool(pathname: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  if (!agentNodeId) throw new Error("AgentNode identity is unavailable.");
  if (!brokerAccess.token || !brokerAccess.port) throw new Error("Broker credential is unavailable.");
  const response = await fetch(`http://127.0.0.1:${brokerAccess.port}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${brokerAccess.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  const value = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(String(value.message ?? value.error ?? "Agent tool request failed."));
  return value;
}

export function boundaryDisposition(decision: GateDecision, hasUI: boolean | undefined): "allow" | "confirm" | "block" {
  if (decision.action === "allow") return "allow";
  if (decision.action === "confirm" && hasUI === true) return "confirm";
  return "block";
}

/** Remove credential-shaped values before an allowed sensitive command/path reaches disk. */
function redactAudit(value: string): string {
  return value.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
}

function loadContext(): GateContext | null {
  try {
    return loadGateContext({
      root: process.cwd(),
      mandatePath: process.env.PI_SUPERAGENT_MANDATE_PATH ?? "",
      approvalHash: process.env.PI_SUPERAGENT_APPROVAL_HASH ?? "",
      assignmentId: process.env.PI_SUPERAGENT_ASSIGNMENT_ID ?? "",
      leaseGeneration: Number(process.env.PI_SUPERAGENT_LEASE_GENERATION),
      commandRuntimePath: process.env.PI_SUPERAGENT_COMMAND_RUNTIME ?? "",
      ...(process.env.PI_SUPERAGENT_ALLOWED_ROOTS
        ? { allowedRootsJson: process.env.PI_SUPERAGENT_ALLOWED_ROOTS }
        : {}),
    });
  } catch {
    return null;
  }
}

export default function boundaryGate(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "delegate_agent",
    label: "Delegate Agent",
    description: "Create a scoped child AgentNode and return its run identity without blocking the model loop.",
    promptSnippet: "Delegate a bounded analysis or write task to an isolated child AgentNode",
    promptGuidelines: [
      "Use delegate_agent only for a bounded subtask that can return a concise report.",
      "Use delegate_agent with mode=read_only unless an independent write workspace is explicitly required.",
      "Polling is handled by the ControlPlane. Use agent_status only when a concrete settlement event asks for it.",
    ],
    parameters: Type.Object({
      goal: Type.String({ minLength: 1, maxLength: 4000 }),
      mode: Type.Union([Type.Literal("read_only"), Type.Literal("write")]),
    }),
    async execute(_toolCallId, params, signal) {
      const started = await brokerTool("/v1/agents/delegate", { goal: params.goal, mode: params.mode }, signal);
      return { content: [{ type: "text", text: JSON.stringify(started.agent) }], details: started };
    },
  });

  pi.registerTool({
    name: "submit_team_plan",
    label: "Submit Team Plan",
    description: "Submit a persistent Pi Lead TeamPlan with fixed executors, profiles and dependencies.",
    promptGuidelines: [
      "Call submit_team_plan once, then end the current turn immediately.",
      "Do not poll while TeamSteps are READY, RUNNING, or WAITING_DEPENDENCY.",
    ],
    parameters: Type.Object({
      goal: Type.String({ minLength: 1, maxLength: 4000 }),
      steps: Type.Array(Type.Object({
        key: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }),
        name: Type.String({ minLength: 1, maxLength: 160 }),
        goal: Type.String({ minLength: 1, maxLength: 4000 }),
        executor: Type.Union([
          Type.Literal("pi"), Type.Literal("codex"), Type.Literal("claude"), Type.Literal("opencode"),
        ]),
        profileId: Type.String({ minLength: 1, maxLength: 64 }),
        mode: Type.Union([Type.Literal("read_only"), Type.Literal("write")]),
        purpose: Type.Union([
          Type.Literal("implementation"), Type.Literal("review"),
          Type.Literal("verification"), Type.Literal("analysis"),
        ]),
        required: Type.Optional(Type.Boolean()),
        dependsOn: Type.Optional(Type.Array(Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }))),
        acceptance: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }))),
        maxAttempts: Type.Optional(Type.Number({ minimum: 1, maximum: 3 })),
      }), { minItems: 1, maxItems: 7 }),
    }),
    async execute(_toolCallId, params, signal) {
      if (agentRole !== "coordinator") throw new Error("TeamPlan tools require a coordinator AgentNode.");
      const value = await brokerTool("/v1/team/plan/submit", params, signal);
      return {
        content: [{ type: "text", text: `TEAM_PLAN_SUBMITTED: end this turn now and wait for the ControlPlane settlement wake.\n${JSON.stringify(value.plan)}` }],
        details: value,
      };
    },
  });

  pi.registerTool({
    name: "team_status",
    label: "Team Status",
    description: "Read the persisted TeamPlan, step dependencies and executor/profile bindings.",
    promptGuidelines: [
      "Call team_status only after a ControlPlane settlement wake, and at most once for that wake.",
      "Do not poll while steps are READY, RUNNING, or WAITING_DEPENDENCY.",
    ],
    parameters: Type.Object({ planId: Type.Optional(Type.String()) }),
    async execute(_toolCallId, params, signal) {
      if (agentRole !== "coordinator") throw new Error("TeamPlan tools require a coordinator AgentNode.");
      const value = await brokerTool("/v1/team/status", params, signal);
      const prefix = value.plan?.state === "ACTIVE"
        ? "TEAM_PLAN_ACTIVE: do not poll or call agent_status. End this turn and wait for the next ControlPlane settlement wake.\n"
        : "";
      return { content: [{ type: "text", text: `${prefix}${JSON.stringify(value.plan)}` }], details: value };
    },
  });

  pi.registerTool({
    name: "request_revision",
    label: "Request Team Revision",
    description: "Reopen an upstream write step after evidenced review findings, invalidating downstream steps.",
    parameters: Type.Object({
      planId: Type.String(),
      targetStepKey: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }),
      sourceStepKey: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }),
      reason: Type.String({ minLength: 1, maxLength: 2000 }),
    }),
    async execute(_toolCallId, params, signal) {
      if (agentRole !== "coordinator") throw new Error("TeamPlan tools require a coordinator AgentNode.");
      const value = await brokerTool("/v1/team/revision", params, signal);
      return {
        content: [{ type: "text", text: `TEAM_PLAN_REVISION_ACCEPTED: end this turn now and wait for the ControlPlane settlement wake.\n${JSON.stringify(value.plan)}` }],
        details: value,
      };
    },
  });

  pi.registerTool({
    name: "request_finalization",
    label: "Request Finalization",
    description: "Ask the ControlPlane to finalize a fully evidenced TeamPlan; this never bypasses delivery checks.",
    parameters: Type.Object({ planId: Type.String() }),
    async execute(_toolCallId, params, signal) {
      if (agentRole !== "coordinator") throw new Error("TeamPlan tools require a coordinator AgentNode.");
      const value = await brokerTool("/v1/team/finalization", params, signal);
      return {
        content: [{ type: "text", text: `TEAM_PLAN_FINALIZED: return the final report now without further tool calls.\n${JSON.stringify(value.plan)}` }],
        details: value,
      };
    },
  });

  pi.registerTool({
    name: "agent_status",
    label: "Agent Status",
    description: "Read a bound descendant AgentNode report.",
    parameters: Type.Object({ agentNodeId: Type.String() }),
    async execute(_toolCallId, params, signal) {
      const value = await brokerTool("/v1/agents/status", { agentNodeId: params.agentNodeId }, signal);
      return { content: [{ type: "text", text: JSON.stringify(value.agent) }], details: value };
    },
  });

  pi.registerTool({
    name: "cancel_agent",
    label: "Cancel Agent",
    description: "Cancel this AgentNode and all of its descendants.",
    parameters: Type.Object({ reason: Type.String({ minLength: 1, maxLength: 2000 }) }),
    async execute(_toolCallId, params, signal) {
      const value = await brokerTool("/v1/agents/cancel", { reason: params.reason }, signal);
      return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
    },
  });

  pi.registerTool({
    name: "start_background_job",
    label: "Start Background Job",
    description: "Start one exact approved command as a low-privilege background Job.",
    parameters: Type.Object({
      commandId: Type.String({ minLength: 1, maxLength: 64 }),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 300000 })),
    }),
    async execute(_toolCallId, params, signal) {
      if (agentMode === "read_only") throw new Error("Read-only AgentNodes cannot start background Jobs.");
      const value = await brokerTool("/v1/jobs/start", {
        commandId: params.commandId,
        ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
      }, signal);
      const job = value.job as Record<string, unknown>;
      return { content: [{ type: "text", text: JSON.stringify(job) }], details: value };
    },
  });

  pi.registerTool({
    name: "background_job_status",
    label: "Background Job Status",
    description: "Read a background Job bound to this AgentNode.",
    parameters: Type.Object({ jobId: Type.String() }),
    async execute(_toolCallId, params, signal) {
      const value = await brokerTool("/v1/jobs/status", { jobId: params.jobId }, signal);
      return { content: [{ type: "text", text: JSON.stringify(value.job) }], details: value };
    },
  });

  pi.registerTool({
    name: "stop_background_job",
    label: "Stop Background Job",
    description: "Stop a background Job bound to this AgentNode.",
    parameters: Type.Object({ jobId: Type.String() }),
    async execute(_toolCallId, params, signal) {
      const value = await brokerTool("/v1/jobs/stop", { jobId: params.jobId }, signal);
      return { content: [{ type: "text", text: JSON.stringify(value.job) }], details: value };
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    const context = loadContext();
    const decision = evaluateToolCall(context, String(event.toolName), event.input);
    const input = event.input as Record<string, unknown> | null | undefined;
    const sensitive = context?.mandate.contract.remoteWrite === true && context.mandate.contract.productionAccess === true
      && decision.action === "allow"
      && (typeof input?.command === "string" || typeof input?.path === "string" || typeof input?.file_path === "string");
    const audit = {
      at: new Date().toISOString(),
      tool: String(event.toolName),
      action: decision.action,
      inputDigest: decision.inputDigest,
      assignmentId: context?.assignmentId ?? null,
      leaseGeneration: context?.leaseGeneration ?? null,
      ...(sensitive ? {
        sensitiveAccess: true,
        command: typeof input?.command === "string" ? redactAudit(input.command) : undefined,
        path: typeof input?.path === "string" ? redactAudit(input.path)
          : typeof input?.file_path === "string" ? redactAudit(input.file_path) : undefined,
      } : {}),
    };
    try {
      const directory = process.env.PI_SUPERAGENT_AUDIT_DIR;
      if (directory) {
        mkdirSync(directory, { recursive: true });
        appendFileSync(path.join(directory, "gate.jsonl"), `${JSON.stringify(audit)}\n`, { encoding: "utf8", mode: 0o600 });
      }
    } catch {
      return { block: true, reason: "Gate audit is unavailable; action blocked." };
    }
    if (decision.action === "block") return { block: true, reason: decision.reason };
    try {
      const token = brokerAccess.token;
      const port = brokerAccess.port;
      if (!token || !port) throw new Error("Broker fence credential is unavailable.");
      const fence = await fetch(`http://127.0.0.1:${port}/fence`, {
        method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
      });
      if (!fence.ok) return { block: true, reason: "Budget, lease or Mandate fence is closed." };
    } catch {
      return { block: true, reason: "Budget fence is unavailable; action blocked." };
    }
    const disposition = boundaryDisposition(decision, ctx.hasUI);
    if (disposition === "allow") return undefined;
    if (disposition === "block") return { block: true, reason: decision.reason };
    const summary = typeof event.input === "object" && event.input
      ? String((event.input as Record<string, unknown>).command ?? (event.input as Record<string, unknown>).path ?? "Tool action").slice(0, 2000)
      : "Tool action";
    const approved = await ctx.ui.confirm(
      "pi-superagent-action",
      JSON.stringify({ toolName: String(event.toolName), reason: decision.reason, summary, inputDigest: decision.inputDigest }),
    );
    return approved ? undefined : { block: true, reason: "Administrator denied this one-time action." };
  });
}
