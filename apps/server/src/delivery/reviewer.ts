import { existsSync, readFileSync } from "node:fs";
import { sha256 } from "@superagent/contracts";
import { z } from "zod";
import type { CheckRun, CommandTemplate, ReviewerReport, TaskContract } from "@superagent/contracts";
import type { Store } from "../store/store.js";

export function deliveryVerificationCommands(contract: TaskContract): CommandTemplate[] {
  return contract.commands.filter((command) => command.verifyOnDelivery !== false);
}

const reportSchema = z.object({
  schemaVersion: z.literal("0.1"),
  ticketId: z.string(),
  finalHead: z.string().regex(/^[a-f0-9]{40,64}$/),
  finalTree: z.string().regex(/^[a-f0-9]{40,64}$/),
  checkRunIds: z.array(z.string()),
  overall: z.enum(["PASS", "FAIL", "NOT_RUN"]),
  acceptance: z.array(z.object({ id: z.string(), status: z.enum(["PASS", "FAIL", "NOT_RUN"]), reason: z.string() })),
  issues: z.array(z.object({ severity: z.enum(["low", "medium", "high"]), path: z.string().nullish(), detail: z.string() })).transform((issues) => issues.map((issue) => ({
    severity: issue.severity, detail: issue.detail, ...(issue.path ? { path: issue.path } : {}),
  }))),
}).strict();

export interface ReviewerSalvageAudit {
  strippedKeys: string[];
  closedDelimiters?: string[];
}

// A truncated Reviewer response can end mid-structure while its content is complete. Only closing
// delimiters are appended, and only when the text is otherwise a clean JSON prefix: no content is
// edited, no value is invented, and an unterminated string or a dangling comma is never repaired.
// Everything appended still has to pass the same strict schema and the same evidence validation.
function closeTruncatedJson(text: string): { text: string; appended: string } | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const character of text) {
    if (escaped) { escaped = false; continue; }
    if (inString) {
      if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{" || character === "[") stack.push(character);
    else if (character === "}" || character === "]") {
      const open = stack.pop();
      if (open !== (character === "}" ? "{" : "[")) return null;
    }
  }
  if (inString || escaped || stack.length === 0) return null;
  const tail = text.trimEnd();
  // A trailing comma or colon means a value is missing, not just a delimiter.
  if (tail.endsWith(",") || tail.endsWith(":")) return null;
  const appended = stack.reverse().map((open) => (open === "{" ? "}" : "]")).join("");
  return { text: tail + appended, appended };
}

export function parseReviewerReport(text: string, salvageAudit?: ReviewerSalvageAudit): ReviewerReport {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    const closed = closeTruncatedJson(trimmed);
    if (!closed) throw error;
    raw = JSON.parse(closed.text);
    salvageAudit?.closedDelimiters?.push(closed.appended);
  }
  try {
    return reportSchema.parse(raw);
  } catch (error) {
    // Reviewer models sometimes echo prompt material (executionEvidence, backgroundJobs,
    // delegatedAgents) back as extra root keys. Strip only unrecognized keys, then re-run
    // the same strict schema; any structural problem still fails the delivery.
    if (!(error instanceof z.ZodError) || error.issues.length === 0 || !error.issues.every((issue) => issue.code === "unrecognized_keys")) throw error;
    const strippedKeys: string[] = [];
    for (const issue of error.issues) {
      if (issue.code !== "unrecognized_keys") throw error;
      let target: unknown = raw;
      for (const segment of issue.path) {
        if (typeof target !== "object" || target === null) throw error;
        target = (target as Record<PropertyKey, unknown>)[segment];
      }
      if (typeof target !== "object" || target === null) throw error;
      for (const key of issue.keys) {
        delete (target as Record<string, unknown>)[key];
        strippedKeys.push([...issue.path.map(String), key].join("."));
      }
    }
    const report = reportSchema.parse(raw);
    salvageAudit?.strippedKeys.push(...strippedKeys);
    return report;
  }
}

export function validateReviewerReport(input: {
  store: Store; contract: TaskContract; report: ReviewerReport; finalHead: string; finalTree: string; assignmentId?: string;
}): { delivered: boolean; reasons: string[] } {
  const { report, contract } = input;
  const reasons: string[] = [];
  if (report.ticketId !== contract.ticketId) reasons.push("Reviewer ticket binding differs.");
  if (report.finalHead !== input.finalHead || report.finalTree !== input.finalTree) reasons.push("Reviewer final HEAD/tree binding differs.");
  const runs = input.store.listCheckRuns(contract.ticketId, input.finalHead).filter((run) => !input.assignmentId || run.assignmentId === input.assignmentId);
  const runIds = runs.map((run) => run.id).sort();
  if (JSON.stringify([...report.checkRunIds].sort()) !== JSON.stringify(runIds)) reasons.push("Reviewer did not bind the exact raw check-run set.");
  if (runs.length !== deliveryVerificationCommands(contract).length || runs.length === 0) reasons.push("Not every approved verification command has a raw run.");
  for (const run of runs) {
    if (run.finalTree !== input.finalTree || run.status !== "PASS" || run.exitCode !== 0) reasons.push(`Raw check ${run.commandId} is not PASS.`);
    const runEvidence = input.store.listEvidence(contract.ticketId).filter((item) => item.checkRunId === run.id);
    if (runEvidence.length !== 1 || !runEvidence[0]!.valid || runEvidence[0]!.sha256 !== run.logSha256 || sha256(readFileSync(run.logPath)) !== run.logSha256) {
      reasons.push(`Evidence hash is invalid for ${run.id}.`);
    }
  }
  for (const item of input.store.listEvidence(contract.ticketId).filter((item) => item.finalHead === input.finalHead)) {
    if (!item.valid || sha256(readFileSync(item.path)) !== item.sha256) reasons.push(`Evidence artifact is invalid: ${item.id}`);
  }
  const acceptance = new Map(report.acceptance.map((item) => [item.id, item]));
  if (acceptance.size !== report.acceptance.length) reasons.push("Duplicate Reviewer acceptance IDs.");
  for (const item of contract.acceptance) {
    const actual = acceptance.get(item.id);
    if (!actual) reasons.push(`Reviewer omitted acceptance ${item.id}.`);
    else if (item.required && actual.status !== "PASS") reasons.push(`Required acceptance ${item.id} is ${actual.status}.`);
  }
  if (report.overall !== "PASS") reasons.push(`Reviewer overall result is ${report.overall}.`);
  if (report.issues.some((issue) => issue.severity === "high")) reasons.push("Reviewer reported a high-severity issue.");
  return { delivered: reasons.length === 0, reasons };
}

export function evidenceForPrompt(store: Store, ticketId: string, finalHead: string, assignmentId?: string): unknown {
  return store.listCheckRuns(ticketId, finalHead).filter((run) => !assignmentId || run.assignmentId === assignmentId).map((run: CheckRun) => ({
    ...run,
    rawLog: readFileSync(run.logPath, "utf8"),
  }));
}

export function executionEvidenceForPrompt(store: Store, ticketId: string): unknown {
  const eventTypes = new Set([
    "acceptance_driver_check",
    "agent_completion_deferred",
    "agent_parent_waiting_child",
    "agent_tree_ready",
    "pending_action",
    "pending_action_answered",
    "input_stored",
    "input_delivered",
  ]);
  const relevantEvents = store.listEvents(ticketId).filter((event) => eventTypes.has(event.type));
  return {
    agentNodes: store.listAgentNodes(ticketId).map((agent) => ({
      id: agent.id,
      parentAgentId: agent.parentAgentId,
      workerSlot: agent.workerSlot,
      mode: agent.mode,
      depth: agent.depth,
      goal: agent.goal,
      state: agent.state,
      error: agent.error,
      report: agent.report ? {
        agentNodeId: agent.report.agentNodeId,
        parentAgentId: agent.report.parentAgentId,
        sessionPath: agent.report.sessionPath,
        baselineHead: agent.report.baselineHead,
        workspaceDigest: agent.report.workspaceDigest,
        mode: agent.report.mode,
        summary: agent.report.summary,
        evidence: agent.report.evidence,
        failures: agent.report.failures,
        changedFiles: agent.report.changedFiles,
        merge: agent.report.merge,
        usage: agent.report.usage,
        createdAt: agent.report.createdAt,
      } : null,
    })),
    backgroundJobs: store.listBackgroundJobs(ticketId).map((job) => {
      const rawLog = existsSync(job.logPath) ? readFileSync(job.logPath, "utf8") : null;
      return {
        id: job.id,
        agentNodeId: job.agentNodeId,
        workerSlot: job.workerSlot,
        commandId: job.commandId,
        commandDigest: job.commandDigest,
        state: job.state,
        pid: job.pid,
        logSha256: job.logSha256,
        timeoutAt: job.timeoutAt,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        exitCode: job.exitCode,
        error: job.error,
        rawLog: rawLog?.slice(-12_000) ?? null,
        rawLogTruncated: (rawLog?.length ?? 0) > 12_000,
      };
    }),
    controlEvents: relevantEvents,
  };
}
