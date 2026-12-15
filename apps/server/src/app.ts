import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import {
  CONTROL_PROTOCOL_VERSION, SOURCE_KINDS, createMandate, canonicalJson,
  type AssistantMessage, type AssistantSession, type Mandate, type ProjectBrief,
  type SystemBudgetSettings, type TaskProposal,
} from "@superagent/contracts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SuperAgentConfig } from "./config.js";
import type { Store } from "./store/store.js";
import { SOURCE_AUTO_REQUIRED_GATES } from "./store/store.js";
import { BUDGET_POLICY } from "./domain/policy.js";
import { PanelAuth, registerAuth } from "./security/auth.js";
import { LocalPanelSource } from "./source/local-panel-source.js";
import { taskProposalSchema, type ProposalRouter } from "./router/router.js";
import { compileContract } from "./domain/policy.js";
import type { Scheduler } from "./scheduler/scheduler.js";
import { ProjectRegistry } from "./config/project-registry.js";
import type { RouterCoordinator } from "./router/router-coordinator.js";
import type { AgentSupervisor } from "./agents/agent-supervisor.js";
import type { TeamOrchestrator } from "./team/team-orchestrator.js";
import type { DaemonRegistry } from "./remote/daemon-registry.js";
import type { ExternalSourceRunner } from "./source/external-source-runner.js";
import type { GitHubOutboxDispatcher } from "./source/github-outbox-dispatcher.js";
import type { MemoryFacade } from "./memory/semantic-memory.js";
import type { SharedMemoryLike } from "./memory/shared-memory.js";

/** The five service operations used by the assistant HTTP routes. */
interface AssistantRuntime {
  listSessions(actor: string): AssistantSession[];
  openSession(input: { scope: AssistantSession["scope"]; projectId?: string; actor: string }): AssistantSession;
  getMessages(sessionId: string, actor: string): AssistantMessage[];
  brief(projectId?: string): ProjectBrief;
  postMessage(input: { sessionId: string; actor: string; content: string; idempotencyKey?: string }): Promise<{
    user: AssistantMessage; reply: AssistantMessage; replayed: boolean;
  }>;
}

export interface AppServices {
  config: SuperAgentConfig;
  store: Store;
  auth: PanelAuth;
  router: ProposalRouter;
  routerCoordinator?: RouterCoordinator;
  scheduler: Scheduler;
  agents?: AgentSupervisor;
  teams?: TeamOrchestrator;
  externalSources?: ExternalSourceRunner;
  outboxDispatcher?: GitHubOutboxDispatcher;
  /** Populated when the remote execution plane is wired. Absent means no second machine is enrolled. */
  daemons?: DaemonRegistry;
  /** Absent means the five assistant routes refuse requests; the ledger remains readable. */
  assistant?: AssistantRuntime;
  /** The semantic provider, when one is configured. Absent means the health route reports "none". */
  memory?: MemoryFacade;
  /** The shared bank used by the assistant and its executors, when Hindsight is configured. */
  sharedMemory?: SharedMemoryLike;
}

const submitSchema = z.object({ projectId: z.string(), requestText: z.string().min(8).max(4000) });
const clarifySchema = z.object({ answer: z.string().min(1).max(4000) });
const decisionSchema = z.object({
  decision: z.enum(["APPROVED", "DENIED"]),
  remember: z.boolean().optional().default(false),
});
const inputSchema = z.object({
  body: z.string().min(1).max(12000), priority: z.number().int().min(1).max(100).optional(),
  dedupKey: z.string().min(1).max(300).optional(),
});
const outboxSchema = z.object({
  ticketId: z.string().min(1), inputId: z.string().min(1).nullable().optional(),
  actionKind: z.string().min(1).max(100), payload: z.record(z.string(), z.unknown()),
  target: z.object({
    kind: z.enum(["github_issue_comment", "github_pull_request", "github_git_ref", "feishu_message", "legacy"]),
    sourceKind: z.enum(SOURCE_KINDS),
    sourceInstanceId: z.string().min(1).max(200),
    externalThreadKey: z.string().min(1).max(500),
    locator: z.string().min(1).max(500),
  }).optional(),
  idempotencyKey: z.string().min(1).max(300),
});
const outboxApprovalSchema = z.object({
  payloadDigest: z.string().length(64), approvalHash: z.string().length(64), expiresAt: z.string().datetime(),
});
const outboxReceiptSchema = z.record(z.string(), z.unknown());
const outboxReasonSchema = z.object({ reason: z.string().min(1).max(2000) });
const outboxReconcileSchema = z.object({
  found: z.boolean().nullable(),
  receipt: outboxReceiptSchema.optional(),
  reason: z.string().min(1).max(2000).optional(),
});
const systemBudgetSchema = z.object({
  dailyLimit: z.number().int().positive(), weeklyLimit: z.number().int().positive(),
  backpressureLimit: z.number().int().positive(), batchSize: z.number().int().min(1).max(100),
});
const agentCancelSchema = z.object({ reason: z.string().min(1).max(1000).optional() });
const sourceInstanceSchema = z.string().min(1).max(200);
const sourceRegisterSchema = z.object({
  sourceKind: z.enum(["github", "feishu"]),
  sourceInstanceId: sourceInstanceSchema,
  filter: z.record(z.string(), z.unknown()).optional(),
});
const sourceModeSchema = z.object({
  sourceKind: z.enum(["github", "feishu"]),
  sourceInstanceId: sourceInstanceSchema,
  mode: z.enum(["off", "observe", "auto"]),
});
const releaseEvidenceSchema = z.object({
  gateId: z.string().regex(/^S[0-9]{2}$/),
  evidencePath: z.string().min(1).max(500),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  // A human-readable note the Panel shows next to each evidence row. The staged proposals carry it, and
  // `.strict()` refused it: `POST /proposals/:id/grant` re-parses the proposal payload through this schema, so
  // every one of the six evidence rows threw unrecognized_key and the proposal could not be approved by anyone,
  // in any session, since the moment it was written. The field is admitted and then dropped: the grant route
  // projects evidence down to gateId/evidencePath/sha256 (app.ts:321) before recording, so `what` cannot reach
  // the approval digest or the release decision. Strictness on everything else stays exactly as it was.
  what: z.string().max(2000).optional(),
}).strict();
const releaseApprovalSchema = z.object({
  id: z.string().min(1).max(200),
  scope: z.string().regex(/^source-auto:(github|feishu):[A-Za-z0-9._:@/-]{1,180}$/),
  requiredGateIds: z.array(z.string().regex(/^S[0-9]{2}$/)).min(1).max(64),
  evidence: z.array(releaseEvidenceSchema).min(1).max(64),
  expiresAt: z.string().datetime().optional(),
});
const releaseRevokeSchema = z.object({
  reason: z.string().min(1).max(2000),
});

function redact(message: string): string {
  return message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
}

/**
 * Read the release proposals an acceptance run staged inside the evidence directory.
 *
 * A malformed or over-long file is reported as an unusable entry rather than thrown, because the Panel has to
 * show a human *why* something cannot be approved. Proposal files are never deleted here.
 */
function readReleaseProposals(evidenceDir: string): Array<{
  id: string; filePath: string; fileName: string; note: string;
  payload: z.input<typeof releaseApprovalSchema>; problem: string | null;
}> {
  if (!existsSync(evidenceDir)) return [];
  const names = readdirSync(evidenceDir).filter((name) => /^release-proposal-.+\.json$/.test(name)).sort();
  return names.map((name) => {
    const filePath = path.join(evidenceDir, name);
    const base = { id: name.replace(/^release-proposal-/, "").replace(/\.json$/, ""), filePath, fileName: name };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (error) {
      return { ...base, note: "", payload: {} as never, problem: `unparseable JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    const record = parsed as { proposalId?: string; note?: string; payload?: unknown };
    const id = typeof record.proposalId === "string" && record.proposalId ? record.proposalId : base.id;
    const note = typeof record.note === "string" ? record.note.slice(0, 500) : "";
    if (!record.payload || typeof record.payload !== "object") {
      return { ...base, id, note, payload: {} as never, problem: "proposal has no payload object" };
    }
    return { ...base, id, note, payload: record.payload as z.input<typeof releaseApprovalSchema>, problem: null };
  });
}

export async function buildApp(services: AppServices): Promise<FastifyInstance> {
  const {
    config, store, auth, router, routerCoordinator, scheduler, agents, teams,
    externalSources, outboxDispatcher, assistant, memory, sharedMemory,
  } = services;
  const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 2 * 1024 * 1024 });
  const source = new LocalPanelSource(store);
  const registry = new ProjectRegistry(config);
  registerAuth(app, { auth, host: config.host, port: config.port });
  app.addHook("onSend", async (_request, reply, payload) => {
    void reply.header("x-superagent-protocol", CONTROL_PROTOCOL_VERSION);
    return payload;
  });
  app.addHook("preHandler", async (request) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method) || request.url.startsWith("/api/auth/")) return;
    if (request.headers["x-superagent-protocol"] !== CONTROL_PROTOCOL_VERSION) {
      const error = new Error(`Protocol mismatch: this server requires ${CONTROL_PROTOCOL_VERSION}.`) as Error & { statusCode?: number };
      error.statusCode = 426;
      throw error;
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const cause = error as Error & { statusCode?: number };
    const status = typeof cause.statusCode === "number" ? cause.statusCode : 400;
    return reply.code(status).send({ error: "request_rejected", message: redact(cause.message) });
  });
  app.get("/api/health", async () => ({
    status: "ok", protocolVersion: CONTROL_PROTOCOL_VERSION, schemaVersion: "0.2",
    pid: process.pid, host: config.host, time: new Date().toISOString(),
  }));
  // Read-only probe of the optional semantic provider. It answers the same health contract the port
  // itself uses, so the Panel can say "none", "down (reason)" or "available" without guessing.
  app.get("/api/memory/health", async () => ({
    memory: memory
      ? await memory.health()
      : { provider: "none", available: false, reason: "No semantic memory facade is wired.", observedAt: new Date().toISOString() },
    shared: sharedMemory?.health
      ? await sharedMemory.health()
      : { provider: "hindsight-shared", available: false, reason: "No shared semantic memory is wired.", observedAt: new Date().toISOString() },
  }));

  app.get("/api/overview", async () => ({
    tasks: store.listTasks(),
    pendingActions: store.listPendingActions().filter((action) => action.state === "PENDING"),
    limits: { maxQueued: BUDGET_POLICY.maxQueued, maxWorkers: config.workerSlots, tokenLimit: BUDGET_POLICY.tokenLimit },
    protocolVersion: CONTROL_PROTOCOL_VERSION,
    threads: store.listThreads(),
    inputs: store.listInputs({ limit: 200 }),
    router: {
      session: store.getRouterSession(), checkpoint: store.getLatestRouterCheckpoint(),
      queued: store.listTriggers({ state: "QUEUED" }).length,
      processing: store.listTriggers({ state: "PROCESSING" }).length,
      // A queue that never moves used to be indistinguishable from a queue that was being worked. These
      // three say whether the coordinator is allowed to run, what its last tick did, and whether the system
      // budget fuse has switched it off.
      draining: store.getFeatureFlags().persistentRouter,
      status: routerCoordinator?.getStatus() ?? null,
      budgetFault: store.getSystemBudgetFault(),
    },
    outbox: store.listOutboxMessages(100),
    systemUsage: store.getSystemBudgetUsage(),
    features: store.getFeatureFlags(),
    agents: { active: store.listActiveAgentNodes().length, total: store.listTasks().reduce((count, task) => count + store.listAgentNodes(task.id).length, 0) },
    jobs: { active: store.listActiveBackgroundJobs().length },
  }));
  app.get("/api/tasks", async () => ({ tasks: store.listTasks() }));
  app.get("/api/sources", async (request) => {
    const query = request.query as { sourceKind?: string; sourceInstanceId?: string; limit?: string };
    const sourceKind = query.sourceKind === "github" || query.sourceKind === "feishu" ? query.sourceKind : undefined;
    const limit = query.limit && /^\d+$/.test(query.limit) ? Math.min(Number(query.limit), 500) : 200;
    const settings = store.listSourceRuntimes();
    const autoGates = Object.fromEntries(settings.map((setting) => [
      `${setting.sourceKind}:${setting.sourceInstanceId}`,
      store.checkSourceAutoRelease(
        setting.sourceKind,
        setting.sourceInstanceId,
        [...SOURCE_AUTO_REQUIRED_GATES],
      ),
    ]));
    return {
      runtime: externalSources?.status() ?? {
        configuredEnabled: false,
        featureFlagEnabled: store.getFeatureFlags().externalSources,
        running: false,
        sources: [],
      },
      settings,
      cursors: store.listSourceCursors(sourceKind, query.sourceInstanceId),
      events: store.listSourceInboxEvents({
        ...(sourceKind ? { sourceKind } : {}),
        ...(query.sourceInstanceId ? { sourceInstanceId: query.sourceInstanceId } : {}),
        limit,
      }),
      observations: store.listSourceObservations(limit),
      actions: store.listSourceActions(limit),
      evaluationFailures: store.listSourceEvaluationFailures(limit),
      followUps: store.listFollowUpLinks(),
      releaseApprovals: store.listReleaseApprovals(undefined, true),
      autoGates,
    };
  });
  app.post("/api/sources/register", async (request, reply) => {
    const input = sourceRegisterSchema.parse(request.body);
    // The status code now tells the truth about what happened: 201 only when the row is new. The old code
    // answered 201 Created while writing nothing at all, which is how a silently ignored project binding looked
    // like a successful registration.
    let existed = true;
    try {
      store.getSourceRuntime(input.sourceKind, input.sourceInstanceId);
    } catch {
      existed = false;
    }
    const setting = store.registerSourceRuntime({
      sourceKind: input.sourceKind,
      sourceInstanceId: input.sourceInstanceId,
      ...(input.filter ? { filter: input.filter } : {}),
    });
    // Binding a project is the event that makes previously ignored threads admissible, so the claims the
    // machine put on them are released here (bounded, and only for the missing-binding rule - see
    // store.releaseFilterIgnoredSourceActions). Observations are never touched, and anything that already
    // created a ticket stays closed.
    const targetProjectId = typeof input.filter?.targetProjectId === "string" ? input.filter.targetProjectId.trim() : "";
    const reevaluated = targetProjectId
      ? store.releaseFilterIgnoredSourceActions(input.sourceKind, input.sourceInstanceId, 200)
      : 0;
    reply.code(existed ? 200 : 201);
    return { setting, reevaluated };
  });
  app.post("/api/sources/mode", async (request, reply) => {
    const input = sourceModeSchema.parse(request.body);
    if (input.mode === "auto") {
      const gate = store.checkSourceAutoRelease(
        input.sourceKind,
        input.sourceInstanceId,
        [...SOURCE_AUTO_REQUIRED_GATES],
      );
      if (!gate.allowed) {
        return reply.code(409).send({
          error: "source_auto_release_required",
          message: `Source auto release approval is incomplete: ${gate.reasons.join(" ")}`,
          missingGateIds: gate.missingGateIds,
          reasons: gate.reasons,
        });
      }
    }
    return {
      setting: store.setSourceMode(input.sourceKind, input.sourceInstanceId, input.mode),
    };
  });
  app.get("/api/release-approvals", async (request) => {
    const query = request.query as { scope?: string; includeRevoked?: string };
    return {
      approvals: store.listReleaseApprovals(
        query.scope,
        query.includeRevoked === "true" || query.includeRevoked === "1",
      ),
      requiredGateIds: [...SOURCE_AUTO_REQUIRED_GATES],
    };
  });
  /**
   * Release proposals staged by an acceptance run, listed for a human to authorise.
   *
   * The gate this serves is the source-auto release: flipping a source to `auto` is refused until a persistent
   * release approval exists for S43-S48, and that approval must be granted by a person, in the Panel, from a
   * real Panel session. Before this endpoint the only way to grant it was to hand-build the POST body with six
   * evidence paths and six digests, which no operator will do from a browser - so in practice the approval would
   * have been written by a script, which is exactly the self-approval the rules forbid.
   *
   * A proposal is a file inside the ControlPlane evidence directory. Listing it never authorises anything: the
   * grant below re-runs the same schema, the same containment check and the same per-file digest verification as
   * a hand-built POST, and records the Panel session's actor as the approver.
   */
  app.get("/api/release-approvals/proposals", async () => {
    const proposals = readReleaseProposals(config.evidenceDir);
    const granted = new Set(store.listReleaseApprovals(undefined, true).map((item) => item.id));
    return {
      evidenceDir: config.evidenceDir,
      requiredGateIds: [...SOURCE_AUTO_REQUIRED_GATES],
      proposals: proposals.map((item) => ({ ...item, alreadyGranted: granted.has(item.payload.id) })),
    };
  });
  app.post("/api/release-approvals/proposals/:id/grant", async (request, reply) => {
    const { id } = request.params as { id: string };
    const found = readReleaseProposals(config.evidenceDir).find((item) => item.id === id);
    if (!found) {
      return reply.code(404).send({ error: "proposal_not_found", message: "No release proposal with that id is staged in the evidence directory." });
    }
    // Same body a human would submit by hand, so every rule on that route applies unchanged, including
    // assertHumanApprovalPrincipal inside recordReleaseApproval and the digest re-verification.
    const input = releaseApprovalSchema.parse(found.payload);
    const evidence = input.evidence.map((item) => {
      const absolute = path.resolve(config.evidenceDir, item.evidencePath);
      const relative = path.relative(config.evidenceDir, absolute);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw Object.assign(new Error("Release evidence must stay inside the ControlPlane evidence directory."), { statusCode: 400 });
      }
      return { ...item, evidencePath: relative };
    });
    for (const item of evidence) {
      const target = path.resolve(config.evidenceDir, item.evidencePath);
      if (!existsSync(target)) {
        throw Object.assign(new Error(`Release evidence file is missing for ${item.gateId}.`), { statusCode: 400 });
      }
      const digest = createHash("sha256").update(readFileSync(target)).digest("hex");
      if (digest !== item.sha256) {
        throw Object.assign(new Error(`Release evidence digest mismatch for ${item.gateId}.`), { statusCode: 400 });
      }
    }
    const approval = store.recordReleaseApproval({
      id: input.id,
      scope: input.scope,
      requiredGateIds: input.requiredGateIds,
      evidence: evidence.map((item) => ({
        gateId: item.gateId,
        evidencePath: path.resolve(config.evidenceDir, item.evidencePath),
        sha256: item.sha256,
      })),
      approver: request.superAgentSession.actor,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      evidenceRoot: config.evidenceDir,
    });
    // The proposal is kept on disk, renamed so it cannot be silently granted twice against a changed digest.
    // Nothing staged is deleted; the ledger keeps the bytes a human actually looked at.
    renameSync(found.filePath, `${found.filePath}.granted-${approval.approvalDigest.slice(0, 12)}`);
    reply.code(201);
    return { approval };
  });
  app.post("/api/release-approvals", async (request, reply) => {
    const input = releaseApprovalSchema.parse(request.body);
    const evidence = input.evidence.map((item) => {
      const absolute = path.resolve(config.evidenceDir, item.evidencePath);
      const relative = path.relative(config.evidenceDir, absolute);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw Object.assign(new Error("Release evidence must stay inside the ControlPlane evidence directory."), { statusCode: 400 });
      }
      return { ...item, evidencePath: relative };
    });
    for (const item of evidence) {
      const target = path.resolve(config.evidenceDir, item.evidencePath);
      const digest = createHash("sha256").update(readFileSync(target)).digest("hex");
      if (digest !== item.sha256) {
        throw Object.assign(new Error(`Release evidence digest mismatch for ${item.gateId}.`), { statusCode: 400 });
      }
    }
    const storedEvidence = evidence.map((item) => ({
      gateId: item.gateId,
      evidencePath: path.resolve(config.evidenceDir, item.evidencePath),
      sha256: item.sha256,
    }));
    reply.code(201);
    return {
      approval: store.recordReleaseApproval({
        id: input.id,
        scope: input.scope,
        requiredGateIds: input.requiredGateIds,
        evidence: storedEvidence,
        approver: request.superAgentSession.actor,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        evidenceRoot: config.evidenceDir,
      }),
    };
  });
  app.post("/api/release-approvals/:id/revoke", async (request) => {
    const { id } = request.params as { id: string };
    const input = releaseRevokeSchema.parse(request.body);
    const approval = store.revokeReleaseApproval({
      id,
      actor: request.superAgentSession.actor,
      reason: input.reason,
    });
    // Revocation must stop an active source atomically; the next transition to
    // auto then fails the persistent release gate.
    const sourceKey = approval.scope.startsWith("source-auto:") ? approval.scope.slice("source-auto:".length) : "";
    const separator = sourceKey.indexOf(":");
    if (separator > 0) {
      const sourceKind = sourceKey.slice(0, separator);
      const sourceInstanceId = sourceKey.slice(separator + 1);
      if ((sourceKind === "github" || sourceKind === "feishu") &&
          store.getSourceRuntime(sourceKind, sourceInstanceId).mode === "auto") {
        store.setSourceMode(sourceKind, sourceInstanceId, "observe");
      }
    }
    return { approval };
  });
  app.post("/api/sources/poll", async () => {
    if (!externalSources) throw new Error("External Source runtime is unavailable.");
    if (!store.getFeatureFlags().externalSources) {
      throw new Error("External Sources Feature Flag is disabled.");
    }
    return { summaries: await externalSources.pollOnce(), runtime: externalSources.status() };
  });
  app.get("/api/threads", async () => ({
    threads: store.listThreads().map((thread) => ({
      ...thread,
      subscription: store.listSubscriptions(thread.id)[0] ?? null,
      inputs: store.listInputs({ ticketId: thread.ticketId }),
      triggers: store.listTriggers({ ticketId: thread.ticketId }),
    })),
  }));
  app.get("/api/router", async () => ({
    session: store.getRouterSession(),
    checkpoint: store.getLatestRouterCheckpoint(),
    messages: store.listRouterMessages(100),
    context: store.listRouterContext(20),
    queued: store.listTriggers({ state: "QUEUED", limit: 500 }),
    failed: store.listTriggers({ state: "FAILED", limit: 200 }),
  }));
  app.post("/api/tasks", async (request, reply) => {
    const input = submitSchema.parse(request.body);
    if (!config.projects.some((project) => project.id === input.projectId)) throw new Error("Project is not registered.");
    const { ticketId } = source.submit({ ...input, actor: request.superAgentSession.actor });
    reply.code(202);
    if (routerCoordinator) routerCoordinator.notify();
    else void router.route(ticketId).catch((error) => {
      store.updateTask(ticketId, { state: "FAILED", failureReason: redact(error instanceof Error ? error.message : String(error)) });
      store.appendEvent(ticketId, { type: "router_failed", level: "error", message: redact(error instanceof Error ? error.message : String(error)) });
    });
    return { ticket: store.getTask(ticketId) };
  });
  app.get("/api/tasks/:id", async (request) => {
    const { id } = request.params as { id: string };
    const events = store.listEvents(id);
    const candidate = [...events].reverse().find((event) => event.type === "candidate_commit");
    const changed = candidate?.data?.changed;
    const deleted = candidate?.data?.deleted;
    return {
      ticket: store.getTask(id),
      thread: store.getThreadByTicket(id),
      sourceEvent: store.getSourceEvent(id),
      events,
      pendingActions: store.listPendingActions(id),
      usageRecords: store.listUsage(id),
      repairAttempts: store.listRepairAttempts(id),
      checkRuns: store.listCheckRuns(id),
      evidence: store.listEvidence(id).map((item) => ({ ...item, path: path.basename(item.path) })),
      reviewReport: store.getReviewReport(id),
      inputs: store.listInputs({ ticketId: id }),
      triggers: store.listTriggers({ ticketId: id }),
      changedFiles: [...(Array.isArray(changed) ? changed : []), ...(Array.isArray(deleted) ? deleted : [])],
      agentNodes: store.listAgentNodes(id),
      backgroundJobs: store.listBackgroundJobs(id),
      teamPlans: store.listTeamPlans(id),
      executorRuns: store.listTeamPlans(id).flatMap((plan) => store.listExecutorRuns(plan.id)),
    };
  });
  app.get("/api/team/plans/:id", async (request) => {
    const { id } = request.params as { id: string };
    return { plan: store.getTeamPlan(id), runs: store.listExecutorRuns(id) };
  });
  app.get("/api/team", async () => ({
    activePlans: store.listActiveTeamPlans(),
    teamsRuntime: Boolean(teams),
  }));
  app.get("/api/agents", async () => ({
    agents: store.listTasks().flatMap((task) => store.listAgentNodes(task.id)),
    jobs: store.listTasks().flatMap((task) => store.listBackgroundJobs(task.id)),
  }));
  // S49 and S50 both need the Panel to show machines and incidents, and neither surface existed at all: the
  // gate could only report an unmet dependency. These reads are the missing half; the write side reuses the
  // already-audited approval, cancel and reconcile routes rather than inventing a second authority.
  app.get("/api/incidents", async (request) => {
    const query = request.query as { ticketId?: string; status?: string; limit?: string };
    const status = query.status === "OPEN" || query.status === "ACKNOWLEDGED" || query.status === "CLOSED"
      ? query.status : undefined;
    return {
      incidents: store.listIncidents({
        ...(query.ticketId ? { ticketId: query.ticketId } : {}),
        ...(status ? { status } : {}),
        limit: Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 200),
      }),
    };
  });

  // S50 requires that acting on an incident is auditable. store.acknowledgeIncident already persists who and
  // when on the row, but it writes no event, so a Panel action would leave no trace in the Ticket timeline that
  // every other operator action writes to. The event is appended here rather than in the store so the Watchdog's
  // own automated path stays event-free and keeps its read-only contract.
  app.post("/api/incidents/:id/acknowledge", async (request, reply) => {
    const { id } = request.params as { id: string };
    const before = store.listIncidents({ limit: 200 }).find((entry) => entry.id === id);
    if (!before) { reply.code(404); return { error: "INCIDENT_NOT_FOUND" }; }
    const incident = store.acknowledgeIncident(id, "Administrator");
    if (!incident) { reply.code(404); return { error: "INCIDENT_NOT_FOUND" }; }
    if (before.status === "OPEN" && incident.status === "ACKNOWLEDGED") {
      store.appendEvent(incident.ticketId, {
        type: "incident_acknowledged", level: "info",
        message: `Watchdog incident ${incident.kind} acknowledged by Administrator.`,
        data: { incidentId: incident.id, kind: incident.kind, severity: incident.severity, safePaused: incident.safePaused },
      });
    }
    return { incident };
  });
  app.get("/api/machines", async () => {
    const enrolled = services.daemons ? services.daemons.list() : [];
    return {
      // The control plane's own host is reported as the one machine this deployment can always speak for, and
      // it is identified by the facts the identity rule now demands rather than by a display name alone.
      local: {
        role: "control-plane",
        hostname: hostname(),
        platform: process.platform,
        dataDir: config.dataDir,
        boundHost: config.host,
        port: config.port,
      },
      daemons: enrolled,
      daemonEnrolmentEnabled: Boolean(services.daemons),
      slots: Array.from({ length: config.workerSlots }, (_unused, index) => `worker-${index + 1}`).map((slot) => {
        // listActiveAgentNodes already filters to the non-terminal states, so the slot view cannot report a
        // finished AgentNode as still holding a Worker.
        const holder = store.listActiveAgentNodes().find((agent) => agent.workerSlot === slot);
        return { slot, busy: Boolean(holder), agentNodeId: holder?.id ?? null, ticketId: holder?.ticketId ?? null };
      }),
    };
  });
  app.get("/api/agents/:id", async (request) => {
    const { id } = request.params as { id: string };
    const agent = store.getAgentNode(id);
    return {
      agent,
      children: store.listAgentNodes(agent.ticketId).filter((candidate) => candidate.parentAgentId === id),
      jobs: store.listBackgroundJobs(agent.ticketId, id),
    };
  });
  app.post("/api/agents/:id/reconcile", async (request) => {
    if (!agents) throw new Error("Agent runtime is unavailable.");
    const { id } = request.params as { id: string };
    return { agent: await agents.reconcileInterrupted(id) };
  });
  app.post("/api/agents/:id/cancel", async (request) => {
    if (!agents) throw new Error("Agent runtime is unavailable.");
    const { id } = request.params as { id: string };
    const input = agentCancelSchema.parse(request.body ?? {});
    return await agents.cancel(id, input.reason ?? "Agent tree cancelled by Administrator.");
  });
  app.post("/api/jobs/:id/stop", async (request) => {
    if (!agents) throw new Error("Agent runtime is unavailable.");
    const { id } = request.params as { id: string };
    return { job: await agents.stopJob(id) };
  });
  app.get("/api/tasks/:id/evidence/:evidenceId", async (request, reply) => {
    const { id, evidenceId } = request.params as { id: string; evidenceId: string };
    const evidence = store.listEvidence(id).find((item) => item.id === evidenceId);
    if (!evidence) throw new Error("Evidence artifact not found.");
    const body = readFileSync(evidence.path);
    return reply.headers({ "content-type": "text/plain; charset=utf-8", "content-disposition": `inline; filename="${path.basename(evidence.path).replaceAll('"', "")}"`, "cache-control": "no-store" }).send(body);
  });
  app.get("/api/tasks/:id/events", async (request) => {
    const { id } = request.params as { id: string };
    const after = Number((request.query as { after?: string }).after ?? 0);
    return { events: store.listEvents(id, Number.isSafeInteger(after) ? after : 0) };
  });
  // Read-only: the whole "why did this Ticket get here" chain in one response, so a human does not have to run
  // five queries to audit a decision. It writes nothing and authorises nothing.
  app.get("/api/tasks/:id/why", async (request) => {
    const { id } = request.params as { id: string };
    return { why: store.getWhyTrace(id) };
  });
  // The human exit for the cross-Ticket chain fuse. The actor comes from the Panel session, the same way the
  // approval route reads it, so a reset is attributable to a person and cannot be issued by an agent.
  app.post("/api/tasks/:id/reset-chain-hops", async (request) => {
    const { id } = request.params as { id: string };
    return store.resetChainHops(id, request.superAgentSession.actor);
  });
  app.post("/api/tasks/:id/clarify", async (request) => {
    const { id } = request.params as { id: string };
    const input = clarifySchema.parse(request.body);
    const task = store.getTask(id);
    if (task.state !== "NEEDS_CLARIFICATION") throw new Error("Ticket is not waiting for clarification.");
    store.appendEvent(id, { type: "clarification", message: input.answer });
    const followUp = store.receiveFollowUp({
      ticketId: id, body: input.answer, actor: request.superAgentSession.actor,
      dedupKey: `clarification:${randomUUID()}`, priority: 100, intent: "reroute",
    });
    store.updateTask(id, { state: "DRAFT", failureReason: null });
    if (routerCoordinator) routerCoordinator.notify();
    else void router.route(id).catch((error) => {
        store.updateTask(id, { state: "FAILED", failureReason: redact(error instanceof Error ? error.message : String(error)) });
      });
    return { ticket: store.getTask(id), input: followUp };
  });
  app.get("/api/tasks/:id/inputs", async (request) => {
    const { id } = request.params as { id: string };
    store.getTask(id);
    return { inputs: store.listInputs({ ticketId: id }), thread: store.getThreadByTicket(id) };
  });
  app.post("/api/tasks/:id/inputs", async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = inputSchema.parse(request.body);
    const value = store.receiveFollowUp({
      ticketId: id, body: input.body, actor: request.superAgentSession.actor,
      dedupKey: input.dedupKey ?? randomUUID(),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      intent: "follow_up",
    });
    routerCoordinator?.notify();
    reply.code(202);
    return { input: value };
  });
  app.post("/api/tasks/:id/approve", async (request) => {
    const { id } = request.params as { id: string };
    const proposal = taskProposalSchema.parse(request.body) as TaskProposal;
    const task = store.getTask(id);
    if (task.state !== "AWAITING_CONFIRMATION") throw new Error(`Ticket cannot be approved from ${task.state}.`);
    const project = config.projects.find((item) => item.id === task.projectId);
    if (!project) throw new Error("Project is not registered.");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const result = await promisify(execFile)(config.gitExecutable, ["--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "credential.helper=", "-C", project.sourcePath, "rev-parse", "HEAD"], { env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" }, windowsHide: true, timeout: 30000 });
    const contract = compileContract({ ticketId: id, project, proposal, baseCommit: result.stdout.trim() });
    const mandate: Mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: request.superAgentSession.actor, confirmedAt: new Date().toISOString() });
    store.revokeMandate(id);
    store.saveContractAndQueue(mandate);
    store.appendEvent(id, { type: "contract_canonicalized", message: "Canonical TaskContract and approval hash persisted.", data: { contractHash: mandate.contractHash, canonicalBytes: Buffer.byteLength(canonicalJson(contract)) } });
    return { ticket: store.getTask(id) };
  });
  app.post("/api/tasks/:id/cancel", async (request) => {
    const { id } = request.params as { id: string };
    await scheduler.cancel(id);
    return { ticket: store.getTask(id) };
  });
  app.post("/api/tasks/:id/resume", async (request) => {
    const { id } = request.params as { id: string };
    await scheduler.resume(id);
    return { ticket: store.getTask(id) };
  });
  app.get("/api/pending-actions", async () => ({ actions: store.listPendingActions() }));
  app.post("/api/pending-actions/:id", async (request) => {
    const { id } = request.params as { id: string };
    const { decision, remember } = decisionSchema.parse(request.body);
    if (remember && request.superAgentSession.actor.trim().toLowerCase() !== "administrator") {
      throw Object.assign(new Error("Standing approval requires an Administrator Panel session."), { statusCode: 403 });
    }
    await scheduler.answerPendingAction(id, decision, request.superAgentSession.actor, remember);
    return { action: store.getPendingAction(id) };
  });
  app.get("/api/outbox", async () => ({ messages: store.listOutboxMessages() }));
  app.post("/api/outbox", async (request, reply) => {
    const input = outboxSchema.parse(request.body);
    const message = store.createOutboxMessage({
      ticketId: input.ticketId, inputId: input.inputId ?? null, actionKind: input.actionKind,
      payload: input.payload, ...(input.target ? { target: input.target } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    reply.code(201);
    return { message };
  });
  app.get("/api/outbox/:id", async (request) => {
    const { id } = request.params as { id: string };
    return { message: store.getOutboxMessage(id) };
  });
  app.post("/api/outbox/:id/approve", async (request) => {
    const { id } = request.params as { id: string };
    const input = outboxApprovalSchema.parse(request.body);
    return {
      message: store.approveOutboxMessage({
        id, payloadDigest: input.payloadDigest, approvalHash: input.approvalHash,
        approvedBy: request.superAgentSession.actor, expiresAt: input.expiresAt,
      }),
    };
  });
  app.post("/api/outbox/:id/dispatch", async (request) => {
    const { id } = request.params as { id: string };
    if (!outboxDispatcher) throw new Error("GitHub Outbox dispatcher is unavailable.");
    return { result: await outboxDispatcher.dispatch(id) };
  });
  app.post("/api/outbox/:id/query", async (request) => {
    const { id } = request.params as { id: string };
    if (!outboxDispatcher) throw new Error("GitHub Outbox dispatcher is unavailable.");
    return { result: await outboxDispatcher.reconcile(id) };
  });
  app.post("/api/outbox/:id/cancel", async (request) => {
    const { id } = request.params as { id: string };
    const input = outboxReasonSchema.parse(request.body);
    return {
      message: store.cancelOutboxMessage({
        id, cancelledBy: request.superAgentSession.actor, reason: input.reason,
      }),
    };
  });
  app.post("/api/outbox/:id/complete", async (request) => {
    const { id } = request.params as { id: string };
    const receipt = outboxReceiptSchema.parse(request.body);
    return { message: store.completeOutboxMessage(id, receipt) };
  });
  app.post("/api/outbox/:id/fail", async (request) => {
    const { id } = request.params as { id: string };
    const input = outboxReasonSchema.parse(request.body);
    return { message: store.failOutboxMessage(id, input.reason) };
  });
  app.post("/api/outbox/:id/reconcile", async (request) => {
    const { id } = request.params as { id: string };
    const input = outboxReconcileSchema.parse(request.body);
    return {
      message: store.reconcileOutboxMessage({
        id, found: input.found,
        ...(input.receipt ? { receipt: input.receipt } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      }),
    };
  });
  app.get("/api/system-usage", async () => ({
    settings: store.getSystemBudgetSettings(), usage: store.getSystemBudgetUsage(),
    records: store.listSystemUsageRecords(),
  }));
  app.post("/api/system-budget", async (request) => ({
    settings: store.updateSystemBudgetSettings(systemBudgetSchema.parse(request.body) as SystemBudgetSettings),
    usage: store.getSystemBudgetUsage(),
  }));
  app.post("/api/router/pause", async (request) => {
    const body = z.object({ paused: z.boolean() }).parse(request.body);
    store.updateRouterSession("router-main", { state: body.paused ? "PAUSED" : "ACTIVE" });
    store.setFeatureFlag("persistentRouter", !body.paused);
    if (!body.paused) routerCoordinator?.notify();
    return { session: store.getRouterSession(), features: store.getFeatureFlags() };
  });
  app.post("/api/router/tick", async () => {
    // status is read first so the queue depth below is the depth this tick actually left behind.
    const status = routerCoordinator ? await routerCoordinator.tick() : null;
    return {
      status,
      session: store.getRouterSession(),
      queued: store.listTriggers({ state: "QUEUED" }).length,
    };
  });
  app.get("/api/settings", async () => ({
    protocolVersion: CONTROL_PROTOCOL_VERSION,
    projects: config.projects,
    model: { provider: "upstream", name: "deepseek-v4.1-flash", roles: ["Router", "Worker", "Reviewer"] },
    budget: {
      activeMinutes: BUDGET_POLICY.activeMinutesCap,
      repairRounds: BUDGET_POLICY.repairRoundsCap,
      tokenLimit: BUDGET_POLICY.tokenLimit,
      roleReservations: { ...BUDGET_POLICY.roleReservations },
    },
    systemBudget: { settings: store.getSystemBudgetSettings(), usage: store.getSystemBudgetUsage() },
    features: store.getFeatureFlags(),
    executors: {
      defaultRootProfileId: config.defaultRootProfile.profileId,
      defaultDelegatedProfileId: config.defaultDelegatedProfile.profileId,
      reviewerProfileId: config.reviewerProfile.profileId,
      codexCliPath: config.codexCliPath,
      profiles: config.executorProfiles.profiles,
    },
    access: { bind: `${config.host}:${config.port}`, remoteWrite: false, productionAccess: false },
  }));
  app.post("/api/features/:name", async (request) => {
    const { name } = request.params as { name: string };
    const featureNames = Object.keys(store.getFeatureFlags()) as Array<keyof ReturnType<Store["getFeatureFlags"]>>;
    if (!featureNames.includes(name as keyof ReturnType<Store["getFeatureFlags"]>)) throw new Error("Unknown Feature Flag.");
    const { enabled } = z.object({ enabled: z.boolean() }).parse(request.body);
    store.setFeatureFlag(name as keyof ReturnType<Store["getFeatureFlags"]>, enabled);
    return { features: store.getFeatureFlags() };
  });
  app.post("/api/settings/projects", async (request) => ({ project: await registry.register(request.body) }));

  const fullAccessSchema = z.object({ enabled: z.boolean(), secret: z.string().min(1).max(512) });
  app.get("/api/full-access", async () => ({
    grants: config.projects.map((project) => store.getFullAccessGrant(project.id)),
    audit: store.listFullAccessAudit(undefined, 100),
  }));
  app.post("/api/full-access/:projectId", async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    if (request.superAgentSession.actor.trim().toLowerCase() !== "administrator") {
      return reply.code(403).send({ message: "Full access requires an Administrator Panel session." });
    }
    const project = config.projects.find((item) => item.id === projectId);
    if (!project) return reply.code(404).send({ message: "Project is not registered." });
    if (!store.getFeatureFlags().assistant) return reply.code(409).send({ message: "Assistant Feature Flag is disabled." });
    const input = fullAccessSchema.parse(request.body);
    if (!auth.verifySecret(input.secret, request.ip)) return reply.code(401).send({ message: "Administrator password verification failed." });
    return { grant: store.setFullAccessGrant(projectId, input.enabled, request.superAgentSession.actor) };
  });

  // These routes reuse the Panel session, CSRF, origin and protocol guards. The flag is read per request.
  const requireAssistant = () => {
    if (!assistant) throw new Error("Assistant runtime is unavailable.");
    if (!store.getFeatureFlags().assistant) throw new Error("Assistant Feature Flag is disabled.");
    return assistant;
  };
  const assistantSessionSchema = z.object({
    scope: z.enum(["global", "project"]),
    // The service and store reject a project session without a registered project.
    projectId: z.string().trim().min(1).max(200).nullable().optional(),
  });
  const assistantMessageSchema = z.object({
    content: z.string().trim().min(1).max(4000),
    idempotencyKey: z.string().min(1).max(300).optional(),
  });
  app.get("/api/assistant/sessions", async (request) => ({
    sessions: await requireAssistant().listSessions(request.superAgentSession.actor),
  }));
  app.post("/api/assistant/sessions", async (request, reply) => {
    const service = requireAssistant();
    const input = assistantSessionSchema.parse(request.body);
    const session = await service.openSession({
      scope: input.scope, ...(input.projectId ? { projectId: input.projectId } : {}), actor: request.superAgentSession.actor,
    });
    reply.code(201);
    return { session };
  });
  app.get("/api/assistant/sessions/:id/messages", async (request) => ({
    messages: await requireAssistant().getMessages((request.params as { id: string }).id, request.superAgentSession.actor),
  }));
  app.post("/api/assistant/sessions/:id/messages", async (request) => {
    const service = requireAssistant();
    const { id } = request.params as { id: string };
    const input = assistantMessageSchema.parse(request.body);
    const result = await service.postMessage({
      sessionId: id, actor: request.superAgentSession.actor, content: input.content,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
    return { message: result.user, reply: result.reply };
  });
  app.get("/api/assistant/brief", async (request) => {
    const service = requireAssistant();
    const query = request.query as { projectId?: string };
    const projectId = typeof query.projectId === "string" ? query.projectId.trim() : "";
    return { brief: await service.brief(projectId ? projectId : undefined) };
  });
  // Read-only and deliberately not flag-gated: it covers every budget category, including after assistant shutdown.
  app.get("/api/assistant/ledger", async () => {
    const ledger = store.getBudgetLedger();
    return { refusals: ledger.refusals, uncapturedCalls: ledger.uncapturedCalls, journalTruncated: ledger.journalTruncated };
  });
  const requireAssistantOrchestrator = () => {
    if (!assistant) throw new Error("Assistant runtime is unavailable.");
    if (!store.getFeatureFlags().assistant) throw new Error("Assistant Feature Flag is disabled.");
    if (!store.getFeatureFlags().assistantOrchestrator) throw new Error("Assistant orchestrator Feature Flag is disabled.");
    return assistant;
  };
  app.get("/api/assistant/plans", async (request) => {
    requireAssistantOrchestrator();
    const query = request.query as { projectId?: string };
    const projectId = typeof query.projectId === "string" ? query.projectId.trim() : "";
    const plans = store.listAssistantPlans(request.superAgentSession.actor, projectId || null)
      .map((plan) => ({ ...plan, steps: store.listAssistantPlanSteps(plan.id) }));
    return { plans };
  });
  app.get("/api/assistant/plans/:id", async (request, reply) => {
    requireAssistantOrchestrator();
    const { id } = request.params as { id: string };
    const plan = store.getAssistantPlan(id, request.superAgentSession.actor);
    if (!plan) return reply.code(404).send({ error: "not_found", message: "Assistant plan not found." });
    return {
      plan, steps: store.listAssistantPlanSteps(plan.id), events: store.listAssistantPlanEvents(plan.id),
    };
  });
  app.post("/api/assistant/plans/:id/cancel", async (request) => {
    requireAssistantOrchestrator();
    const { id } = request.params as { id: string };
    const result = store.cancelAssistantPlan(id, request.superAgentSession.actor);
    return { plan: result.plan, skippedSteps: result.skippedSteps, steps: store.listAssistantPlanSteps(id) };
  });
  app.get("/api/assistant/stats", async (request) => {
    if (!store.getFeatureFlags().assistant) throw new Error("Assistant Feature Flag is disabled.");
    const query = request.query as { projectId?: string };
    const projectId = typeof query.projectId === "string" ? query.projectId.trim() : "";
    return { stats: store.getAssistantTaskStats(request.superAgentSession.actor, projectId || null) };
  });
  if (existsSync(config.webDistDir)) {
    await app.register(fastifyStatic, { root: config.webDistDir, prefix: "/", cacheControl: true, maxAge: "1h" });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "not_found" });
      if (["GET", "HEAD"].includes(request.method)) return reply.sendFile("index.html", { cacheControl: false, maxAge: 0 });
      return reply.code(404).send({ error: "not_found" });
    });
  }
  return app;
}
