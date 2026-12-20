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
import { WorkItemQueryService } from "./assistant/work-item-query.js";
import { resolveWorkItemScope } from "./assistant/work-item-scope.js";
import { validateListQuery, validateReadCursor, toWorkItemErrorResponse, WorkItemQueryError } from "./assistant/work-item-validation.js";
import { buildStopPreview } from "./assistant/stop-preview.js";
import { executeStopFurtherDispatch } from "./assistant/stop-execution.js";
import {
  executeStopInFlight, finalizeStopInFlightExecution, retryStopInFlight,
} from "./assistant/stop-inflight.js";
import { validateStopCommand } from "./assistant/stop-validation.js";
import { executeOverallAcceptance } from "./assistant/overall-acceptance.js";
import { importAnnotationDraft } from "./assistant/annotation-import.js";
import { submitFeedback } from "./assistant/feedback-submit.js";
import {
  annotationFileLineCounts,
  buildReviewContext,
  isReviewSessionCandidateCurrent,
  normaliseReviewDraftEntries,
  registerReviewSessionFromTicket,
  relocateReviewAnnotation,
} from "./assistant/review-context.js";
import { buildReviewAudit, ReviewAuditCursorError } from "./assistant/review-audit.js";
import { STOP_MODES, type StopMode } from "@superagent/contracts";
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

const submitSchema = z.object({
  projectId: z.string(), requestText: z.string().min(8).max(4000),
  /** P0-016: optional client idempotency key; a retry reuses the first Ticket, conflicts are refused. */
  idempotencyKey: z.string().min(1).max(300).optional(),
});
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

// React text nodes remain the primary XSS boundary. The CSP is the second boundary: production
// scripts and connections are same-origin, frames/objects are blocked, and inline style attributes
// remain allowed only for the existing usage/progress bars and agent-depth padding.
export const PANEL_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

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
    void reply.header("content-security-policy", PANEL_CONTENT_SECURITY_POLICY);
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
    // New assistant home page: server config AND the assistant master flag. Presentation only.
    assistantHomeV2: config.assistantHomeV2 && store.getFeatureFlags().assistant,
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
    // P0-016: a client idempotency key becomes a deterministic event id, so a retry gets the first
    // Ticket back. The same key with different content or a different actor is refused, never merged.
    const actor = request.superAgentSession.actor;
    const eventId = input.idempotencyKey
      ? `task-${createHash("sha256").update(`${actor}:${input.projectId}:${input.idempotencyKey}`).digest("hex").slice(0, 40)}`
      : undefined;
    if (eventId) {
      // Check before creating anything: a conflicting key must not even produce a Ticket.
      const existing = (() => { try { return store.getSourceEventById(eventId); } catch { return null; } })();
      if (existing && (existing.requestText !== input.requestText.trim() || existing.actor.id !== actor)) {
        const conflict = new Error("Idempotency key was already used with different content.") as Error & { statusCode?: number };
        conflict.statusCode = 409;
        throw conflict;
      }
    }
    const { ticketId } = source.submit({ ...input, actor, ...(eventId ? { eventId } : {}) });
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
    // P0-020: the answer is persisted, so the real session actor participates on the item.
    store.recordParticipation({
      ticketId: id, actor: request.superAgentSession.actor, kind: "participated",
      sourceId: `clarify:${id}:${followUp.id}`, payload: { intent: "clarification" },
    });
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
    // P0-020: the approval succeeded, so the confirmed-by actor participates on the item.
    store.recordParticipation({
      ticketId: id, actor: mandate.confirmedBy, kind: "participated",
      sourceId: `approve:${id}:${mandate.mandateId}`, payload: { approvalHash: mandate.approvalHash },
    });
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
    model: {
      provider: "caopi",
      name: process.env.PI_SUPERAGENT_MODEL?.trim() || "deepseek-v4.1-flash",
      roles: ["Router", "Worker", "Reviewer"],
    },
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
  // P0-044..048: the new assistant-home routes. One guard: authentication first (the global
  // hooks already enforce Origin/Host/CSRF), then the assistant master flag and the new-home
  // server switch, then scope resolution. The actor comes from the session only; the query
  // parameters never carry an actor. GETs do not require CSRF; the one write does.
  const workItemQuery = new WorkItemQueryService(store);
  const requireAssistantHomeScope = (request: { superAgentSession: { actor: string } }) => {
    if (!store.getFeatureFlags().assistant) {
      const error = new WorkItemQueryError("FEATURE_DISABLED", "The assistant feature is disabled.");
      throw error;
    }
    if (!config.assistantHomeV2) {
      // The new home does not exist while the server switch is off: indistinguishable from 404.
      const error = new WorkItemQueryError("NOT_FOUND", "The assistant home is not enabled.");
      throw error;
    }
    return resolveWorkItemScope({
      actor: request.superAgentSession.actor,
      store,
      registeredProjectIds: config.projects.map((project) => project.id),
    });
  };
  const sendWorkItemError = (reply: { code: (value: number) => { send: (body: unknown) => unknown } }, cause: unknown) => {
    const mapped = toWorkItemErrorResponse(cause);
    return reply.code(mapped.status).send(mapped.body);
  };

  app.get("/api/assistant/home", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const query = request.query as Record<string, string | undefined>;
      const sessionId = query.sessionId?.trim() || undefined;
      const projectId = query.projectId?.trim() || undefined;
      const focusId = query.focusId?.trim() || undefined;
      const periodParam = query.period;
      const period = periodParam === "week" || periodParam === "lastWeek" || periodParam === "month" || periodParam === "custom"
        ? periodParam : "today";
      const scoped = resolveWorkItemScope({
        actor: scope.actor, store, registeredProjectIds: config.projects.map((project) => project.id),
        ...(sessionId ? { sessionId } : {}), ...(projectId ? { projectId } : {}),
      });
      return workItemQuery.getHome(scoped, {
        period, ...(focusId ? { focusId } : {}),
      });
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  app.get("/api/assistant/work-items", async (request, reply) => {
    try {
      const base = requireAssistantHomeScope(request);
      const query = request.query as Record<string, string | undefined>;
      const parsed = validateListQuery(query);
      const sessionId = parsed.sessionId?.trim() || undefined;
      const projectId = parsed.projectId?.trim() || undefined;
      const scope = (sessionId || projectId)
        ? resolveWorkItemScope({
            actor: base.actor, store, registeredProjectIds: config.projects.map((project) => project.id),
            ...(sessionId ? { sessionId } : {}), ...(projectId ? { projectId } : {}),
          })
        : base;
      return workItemQuery.queryWorkItems(scope, {
        role: parsed.role, metric: parsed.metric, period: parsed.period,
        ...(parsed.from !== undefined ? { from: parsed.from } : {}),
        ...(parsed.to !== undefined ? { to: parsed.to } : {}),
        ...(parsed.state !== undefined ? { state: parsed.state } : {}),
        ...(parsed.q !== undefined ? { q: parsed.q } : {}),
        ...(parsed.snapshot !== undefined ? { snapshot: parsed.snapshot } : {}),
        ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}),
        limit: parsed.limit,
      });
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  app.get("/api/assistant/work-items/:id", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const query = request.query as Record<string, string | undefined>;
      const afterSeq = query.afterSeq && /^\d+$/.test(query.afterSeq) ? Number(query.afterSeq) : 0;
      const limit = query.limit && /^\d+$/.test(query.limit) ? Math.min(Number(query.limit), 100) : 50;
      const detail = workItemQuery.getWorkItemDetail(scope, id, afterSeq, limit);
      if (!detail) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      return detail;
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  // P1-011: server-computed stop preview for a work item; never the UI's current focus.
  const assertWorkItemInScope = (
    scope: ReturnType<typeof requireAssistantHomeScope>,
    itemId: string,
  ) => {
    const item = store.getWorkItem(itemId);
    if (!item) return null;
    // Reuse the exact read authorization the detail route uses. An item outside the actor's
    // project/session scope is indistinguishable from a missing one.
    return workItemQuery.getWorkItemDetail(scope, itemId, 0, 1) ? item : null;
  };
  const stopBodySchema = z.object({
    revision: z.number().int().min(1),
    mode: z.enum(STOP_MODES),
    ticketIds: z.array(z.string().min(1).max(160)).max(500),
    confirmToken: z.string().regex(/^[a-f0-9]{64}$/),
  });
  const stopTicket = async (ticketId: string) => {
    try {
      // Reuse the existing Scheduler.cancel/Worker stop path. Its success is judged from
      // the persisted Ticket below; this adapter never fabricates a stopped result.
      await services.scheduler.cancel(ticketId);
    } catch {
      // Receipt notes are persisted and returned to the browser. Never copy a worker/socket/
      // filesystem error message across that boundary; diagnostics belong in the server log.
      app.log.warn({ ticketId }, "scheduler_cancel_failed");
      return {
        ticketId, result: "failed" as const,
        note: "scheduler_cancel_failed",
      };
    }
    let state = "";
    try { state = store.getTask(ticketId).state; } catch { /* verified as unknown below */ }
    if (state === "CANCELLED") return { ticketId, result: "stopped" as const, note: null };
    if (state) return { ticketId, result: "processing" as const, note: `ticket_state_${state.toLowerCase()}` };
    return { ticketId, result: "unknown" as const, note: "ticket_not_found" };
  };

  app.get("/api/assistant/work-items/:id/stop-preview", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const preview = buildStopPreview(store, { itemId: item.id });
      if (!preview) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      return preview;
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  // P1-007..011: confirm and execute a stop. The client never supplies a new "current set":
  // its preview token and ID set must exactly match a fresh server preview. A stale token is
  // rejected without creating a confirmation or touching a Ticket.
  app.post("/api/assistant/work-items/:id/stop", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const parsed = stopBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: "INVALID_ARGUMENT", message: "Stop confirmation requires revision, mode, ticketIds and confirmToken." },
        });
      }
      const body = parsed.data;
      const mode = body.mode as StopMode;

      // A lost response or double-click must replay the immutable confirmation even though the
      // Ticket set has changed as a consequence of that first execution.
      const replay = store.findStopConfirmation({
        itemId: id, revision: body.revision, mode, ticketIds: body.ticketIds,
        confirmToken: body.confirmToken, actor: scope.actor,
      });
      if (replay) {
        const execution = executeStopFurtherDispatch(store, replay, scope.actor);
        if (!execution.ok) {
          return reply.code(409).send({
            error: { code: "STOP_CONFIRMATION_STALE", message: execution.reason ?? "The stop confirmation is stale." },
            execution,
          });
        }
        const outcomes = mode === "stopIncludingInFlight" && replay.ticketIds.length > 0
          ? await executeStopInFlight(store, replay, scope.actor, stopTicket)
          : [];
        return {
          execution: finalizeStopInFlightExecution(store, replay, execution, outcomes),
          outcomes,
          replayed: true,
        };
      }

      const preview = buildStopPreview(store, { itemId: id });
      if (!preview) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });

      const expectedIds = preview.inFlightTickets.map((ticket) => ticket.ticketId);
      const submittedIds = [...body.ticketIds].sort();
      const expectedSorted = [...expectedIds].sort();
      const stale = body.revision !== preview.revision
        || body.confirmToken !== preview.confirmToken
        || submittedIds.length !== expectedSorted.length
        || submittedIds.some((ticketId, index) => ticketId !== expectedSorted[index]);
      if (stale) {
        return reply.code(409).send({
          error: {
            code: "STOP_CONFIRMATION_STALE",
            message: "The work item or its in-flight Ticket set changed. Review the new preview before confirming again.",
          },
          preview,
        });
      }
      if (mode === "stopFurtherDispatch" && preview.undispatchedStepIds.length === 0) {
        return reply.code(409).send({
          error: { code: "NOTHING_TO_STOP", message: "There are no undispatched steps to cancel." },
          preview,
        });
      }
      if (mode === "stopIncludingInFlight" && expectedIds.length === 0) {
        return reply.code(409).send({
          error: { code: "NOTHING_TO_STOP", message: "There are no in-flight Tickets to stop." },
          preview,
        });
      }
      const projectOfTicket: Record<string, string> = {};
      for (const ticket of preview.inFlightTickets) projectOfTicket[ticket.ticketId] = preview.projectId;
      const rejections = validateStopCommand(
        { itemId: id, revision: body.revision, mode, ticketIds: body.ticketIds, confirmToken: body.confirmToken },
        {
          confirmedTicketIds: expectedIds,
          projectOfTicket,
          confirmedRevision: preview.revision,
        },
      );
      if (rejections.length > 0) {
        return reply.code(409).send({
          error: { code: "STOP_CONFIRMATION_REJECTED", message: rejections[0]!.message },
          rejections,
          preview,
        });
      }

      const confirmation = store.confirmStop({
        itemId: id, revision: preview.revision, mode: mode as StopMode,
        ticketIds: expectedIds, confirmToken: preview.confirmToken, actor: scope.actor,
      });
      const execution = executeStopFurtherDispatch(store, confirmation, scope.actor);
      if (!execution.ok) {
        const fresh = buildStopPreview(store, { itemId: id });
        return reply.code(409).send({
          error: { code: "STOP_CONFIRMATION_STALE", message: execution.reason ?? "The stop confirmation is stale." },
          execution,
          ...(fresh ? { preview: fresh } : {}),
        });
      }
      const outcomes = mode === "stopIncludingInFlight" && expectedIds.length > 0
        ? await executeStopInFlight(store, confirmation, scope.actor, stopTicket)
        : [];
      return {
        execution: finalizeStopInFlightExecution(store, confirmation, execution, outcomes),
        outcomes,
        replayed: false,
      };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  // P1-010: an explicit retry is allowed only for the immutable confirmation the user already
  // approved, and only while its latest per-ticket receipt is failed/unknown (or no attempt was
  // persisted before a crash) and the Ticket is still in flight. A durable "processing" receipt
  // is deliberately not retryable because the control plane cannot prove the external stop did
  // not already happen once its response was lost.
  app.post("/api/assistant/work-items/:id/stop/retry", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const parsed = stopBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: "INVALID_ARGUMENT", message: "Stop retry requires revision, mode, ticketIds and confirmToken." },
        });
      }
      const body = parsed.data;
      if (body.mode !== "stopIncludingInFlight") {
        return reply.code(409).send({
          error: { code: "STOP_NOT_RETRYABLE", message: "Only a confirmed in-flight stop request can be retried." },
        });
      }
      const confirmation = store.findStopConfirmation({
        itemId: id, revision: body.revision, mode: body.mode,
        ticketIds: body.ticketIds, confirmToken: body.confirmToken, actor: scope.actor,
      });
      if (!confirmation) {
        return reply.code(404).send({
          error: { code: "STOP_CONFIRMATION_NOT_FOUND", message: "No matching confirmed stop request exists." },
        });
      }
      const retryable = store.retryableStopTickets(confirmation.id);
      if (retryable.length === 0) {
        return reply.code(409).send({
          error: {
            code: "STOP_NOT_RETRYABLE",
            message: "No confirmed Ticket currently has a failed or unknown stop retryable state.",
          },
        });
      }
      const outcomes = await retryStopInFlight(store, confirmation, scope.actor, stopTicket);
      return { outcomes, retryableBefore: retryable };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  // P1-014/015: overall acceptance is an explicit, audited command. GET/detail refresh never
  // executes it, and the caller supplies at most the revision they saw; the candidate set, ticket
  // IDs, attempts and evidence always come from the database.
  app.post("/api/assistant/work-items/:id/overall-acceptance", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const parsed = z.object({ revision: z.number().int().min(1).optional() }).strict().safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: "INVALID_ARGUMENT", message: "Overall acceptance accepts only an optional positive revision." } });
      }
      const revisions = store.listWorkItemRevisions(id);
      const latest = revisions.at(-1)?.revision;
      const target = parsed.data.revision ?? latest;
      if (target === undefined || latest === undefined || target !== latest) {
        return reply.code(409).send({ error: { code: "SNAPSHOT_STALE", message: "The requested revision is not current for this item." } });
      }
      const execution = executeOverallAcceptance(store, id, target);
      return { execution };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  // P2-002..016: review sessions, manual-open context, annotations, relocation and the audit
  // timeline all use the authenticated work-item scope. The client never supplies the authoritative
  // project, actor, Ticket candidate or source provenance.
  const reviewLifecycleError = (
    reply: { code: (value: number) => { send: (body: unknown) => unknown } },
    reason: string,
  ) => {
    const notFound = new Set(["ticket_item_mismatch", "ticket_not_found", "ticket_project_mismatch", "annotation_not_found"]);
    const forbidden = new Set(["review_session_scope_mismatch"]);
    const status = notFound.has(reason) ? 404 : forbidden.has(reason) ? 403 : 409;
    return reply.code(status).send({
      error: { code: reason.toUpperCase(), message: "The review action could not be completed in the current scope.", reason },
    });
  };
  const scopedReviewSession = (
    scope: ReturnType<typeof requireAssistantHomeScope>,
    item: NonNullable<ReturnType<typeof assertWorkItemInScope>>,
    sessionId: string,
  ) => {
    const session = store.getReviewSession(sessionId);
    if (!session || session.itemId !== item.id || session.projectId !== item.projectId
      || session.actor !== scope.actor) return null;
    return session;
  };
  const reviewSessionBodySchema = z.object({ ticketId: z.string().trim().min(1).max(160) }).strict();
  const reviewAnnotationBodySchema = z.object({
    sessionId: z.string().trim().min(1).max(160),
    draft: z.object({
      noteId: z.string().trim().min(1).max(160),
      version: z.number().int().min(1).max(1_000_000),
      file: z.string().trim().min(1).max(500),
      lineRange: z.object({
        start: z.number().int().min(1),
        end: z.number().int().min(1),
      }).strict(),
      body: z.string().max(20_000),
      source: z.string().trim().min(1).max(100),
      createdAt: z.string().datetime(),
    }).strict(),
  }).strict();
  const reviewRelocateBodySchema = z.object({ sessionId: z.string().trim().min(1).max(160) }).strict();
  const reviewDraftEntrySchema = z.object({
    noteId: z.string().trim().min(1).max(160),
    version: z.number().int().min(1).max(1_000_000),
    body: z.string().max(20_000),
    source: z.string().trim().min(1).max(100),
    included: z.boolean(),
    staleReason: z.string().trim().max(160).nullable().optional(),
  }).strict();
  const reviewDraftBodySchema = z.object({
    itemId: z.string().trim().min(1).max(160),
    sessionId: z.string().trim().min(1).max(160),
    candidate: z.string().max(160).optional(),
    entries: z.array(reviewDraftEntrySchema).max(200),
  }).strict();
  const reviewSubmitBodySchema = z.object({
    revision: z.number().int().min(1),
    ticketId: z.string().trim().min(1).max(160),
    reviewSessionId: z.string().trim().min(1).max(160),
    candidate: z.string().min(1).max(160),
    entries: z.array(reviewDraftEntrySchema).min(1).max(200),
  }).strict();

  app.post("/api/assistant/work-items/:id/review-sessions", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const parsed = reviewSessionBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: "INVALID_ARGUMENT", message: "A mapped ticketId is required." } });
      }
      const project = config.projects.find((candidate) => candidate.id === item.projectId);
      if (!project) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Project is not registered." } });
      const result = registerReviewSessionFromTicket(store, config, project, {
        itemId: item.id, ticketId: parsed.data.ticketId, actor: scope.actor,
      });
      if (!result.ok) return reviewLifecycleError(reply, result.reason);
      reply.code(result.duplicate ? 200 : 201);
      return { session: result.session, duplicate: result.duplicate };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  app.get("/api/assistant/work-items/:id/review", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const project = config.projects.find((candidate) => candidate.id === item.projectId);
      if (!project) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Project is not registered." } });
      const query = request.query as Record<string, string | undefined>;
      const sessionId = query.sessionId?.trim() || null;
      const ticketId = query.ticketId?.trim() || null;
      const context = buildReviewContext(store, config, project, {
        itemId: item.id, actor: scope.actor, sessionId, ticketId,
      });
      if (sessionId && context.session?.id !== sessionId) {
        return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Review session not found." } });
      }
      return context;
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  app.get("/api/assistant/work-items/:id/review-audit", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const query = request.query as Record<string, string | undefined>;
      const limit = query.limit && /^\d+$/.test(query.limit) ? Number(query.limit) : 50;
      const audit = buildReviewAudit(store, {
        projectId: item.projectId,
        itemId: item.id,
        afterKey: query.afterKey?.trim() || null,
        limit,
      });
      return audit;
    } catch (cause) {
      if (cause instanceof ReviewAuditCursorError) {
        return reply.code(409).send({ error: { code: cause.code, message: cause.message } });
      }
      return sendWorkItemError(reply, cause);
    }
  });

  app.post("/api/assistant/work-items/:id/review-annotations", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const parsed = reviewAnnotationBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: "INVALID_ARGUMENT", message: "A valid annotation draft and sessionId are required." } });
      }
      const session = scopedReviewSession(scope, item, parsed.data.sessionId);
      if (!session) return reviewLifecycleError(reply, "review_session_scope_mismatch");
      if (!isReviewSessionCandidateCurrent(store, config, session)) {
        return reviewLifecycleError(reply, "review_session_stale");
      }
      const counts = annotationFileLineCounts(store, config, session, parsed.data.draft.file);
      if (!counts.ok) return reviewLifecycleError(reply, counts.reason);
      const result = importAnnotationDraft(store, {
        ...parsed.data.draft,
        ticketId: session.ticketId,
        candidate: session.candidateKey,
      }, {
        actor: scope.actor,
        projectId: item.projectId,
        itemId: item.id,
        ticketId: session.ticketId,
        reviewSessionId: session.id,
        fileLineCounts: counts.fileLineCounts,
        assertCandidateCurrent: () => isReviewSessionCandidateCurrent(store, config, session),
      });
      if (!result.ok) return reviewLifecycleError(reply, result.reason ?? "annotation_import_failed");
      reply.code(result.duplicate ? 200 : 201);
      return { import: result };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  app.post("/api/assistant/work-items/:id/review-annotations/:annotationId/relocate", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id, annotationId } = request.params as { id: string; annotationId: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const parsed = reviewRelocateBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: "INVALID_ARGUMENT", message: "A target sessionId is required." } });
      }
      const target = scopedReviewSession(scope, item, parsed.data.sessionId);
      if (target && !isReviewSessionCandidateCurrent(store, config, target)) {
        return reviewLifecycleError(reply, "review_session_stale");
      }
      const result = relocateReviewAnnotation(store, config, {
        annotationId,
        targetSessionId: parsed.data.sessionId,
        itemId: item.id,
        projectId: item.projectId,
        actor: scope.actor,
        ...(target ? {
          assertTargetCurrent: () => isReviewSessionCandidateCurrent(store, config, target),
        } : {}),
      });
      if (!result.ok) return reviewLifecycleError(reply, result.reason);
      return { relocation: result.relocation, noteId: result.noteId, version: result.version };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  // P2-010: save a feedback draft for the user's confirmation. The system stores it but never
  // auto-sends it to a Worker; edits preserve the annotation source and version.
  app.post("/api/assistant/feedback-draft", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const parsed = reviewDraftBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: "INVALID_ARGUMENT", message: "A valid itemId, sessionId and entries are required." } });
      }
      const item = assertWorkItemInScope(scope, parsed.data.itemId);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const session = scopedReviewSession(scope, item, parsed.data.sessionId);
      if (!session) return reviewLifecycleError(reply, "review_session_scope_mismatch");
      if (!isReviewSessionCandidateCurrent(store, config, session)) {
        return reviewLifecycleError(reply, "review_session_stale");
      }
      if (parsed.data.candidate !== undefined && parsed.data.candidate !== session.candidateKey) {
        return reviewLifecycleError(reply, "expired_candidate");
      }
      const normalised = normaliseReviewDraftEntries(
        store, config, session, parsed.data.entries.map((entry) => ({
          noteId: entry.noteId,
          version: entry.version,
          body: entry.body,
          source: entry.source,
          included: entry.included,
          staleReason: entry.staleReason ?? null,
        })),
      );
      if (!normalised.ok) return reviewLifecycleError(reply, normalised.reason);
      const changedDuringSave = new Error("review candidate changed during draft save");
      try {
        const draft = store.transaction(() => {
          if (!isReviewSessionCandidateCurrent(store, config, session)) throw changedDuringSave;
          const saved = store.saveFeedbackDraft({
            itemId: item.id,
            projectId: item.projectId,
            actor: scope.actor,
            candidate: session.candidateKey,
            entries: normalised.entries,
          });
          if (!isReviewSessionCandidateCurrent(store, config, session)) throw changedDuringSave;
          return saved;
        });
        return { draft };
      } catch (cause) {
        if (cause === changedDuringSave) return reviewLifecycleError(reply, "review_session_stale");
        throw cause;
      }
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  app.post("/api/assistant/work-items/:id/feedback-submit", async (request, reply) => {
    try {
      const scope = requireAssistantHomeScope(request);
      const { id } = request.params as { id: string };
      const item = assertWorkItemInScope(scope, id);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Work item not found." } });
      const parsed = reviewSubmitBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: "INVALID_ARGUMENT", message: "A revision, ticketId, session, candidate and confirmed entries are required." } });
      }
      const reviewSession = scopedReviewSession(scope, item, parsed.data.reviewSessionId);
      if (reviewSession && !isReviewSessionCandidateCurrent(store, config, reviewSession)) {
        return reviewLifecycleError(reply, "review_session_stale");
      }
      const result = submitFeedback(store, {
        projectId: item.projectId,
        itemId: item.id,
        revision: parsed.data.revision,
        ticketId: parsed.data.ticketId,
        reviewSessionId: parsed.data.reviewSessionId,
        candidate: parsed.data.candidate,
        actor: scope.actor,
        assertCandidateCurrent: () => isReviewSessionCandidateCurrent(store, config, reviewSession!),
        entries: parsed.data.entries.map((entry) => ({
          noteId: entry.noteId,
          version: entry.version,
          body: entry.body,
          source: entry.source,
          included: entry.included,
          staleReason: entry.staleReason ?? null,
        })),
      });
      if (!result.ok) return reviewLifecycleError(reply, result.reason ?? "feedback_submit_failed");
      return { result };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
  });

  app.post("/api/assistant/read-cursor", async (request, reply) => {
    try {
      const baseScope = requireAssistantHomeScope(request);
      const body = validateReadCursor(request.body);
      // Decode only a server-signed token for this actor, then re-authorize the project/session
      // named inside it against current server state. A caller cannot attach a global token to a
      // project cursor or substitute another period/filter shape.
      const claims = workItemQuery.readSnapshotClaims(baseScope.actor, body.snapshot);
      if (!claims || claims.scopeKey !== body.scopeKey || claims.filters.actor !== baseScope.actor) {
        return reply.code(409).send({ error: { code: "SNAPSHOT_STALE", message: "Snapshot is stale; refresh counts and the first page." } });
      }
      let scope: ReturnType<typeof requireAssistantHomeScope>;
      try {
        scope = resolveWorkItemScope({
          actor: baseScope.actor,
          store,
          registeredProjectIds: config.projects.map((project) => project.id),
          ...(claims.filters.projectId ? { projectId: claims.filters.projectId } : {}),
          ...(claims.filters.sessionId ? { sessionId: claims.filters.sessionId } : {}),
        });
      } catch {
        return reply.code(409).send({ error: { code: "SNAPSHOT_STALE", message: "Snapshot is stale; refresh counts and the first page." } });
      }
      if (scope.scopeKey !== body.scopeKey || claims.filters.projectId !== scope.projectId) {
        return reply.code(409).send({ error: { code: "SNAPSHOT_STALE", message: "Snapshot is stale; refresh counts and the first page." } });
      }
      // The snapshot must still belong to the current actor/scope and be fresh; its stored
      // watermark is the displayed upper bound the cursor may rise to.
      const payload = workItemQuery.verifyReadSnapshot(scope, body.snapshot);
      if (!payload) return reply.code(409).send({ error: { code: "SNAPSHOT_STALE", message: "Snapshot is stale; refresh counts and the first page." } });
      const after = workItemQuery.applyReadCursor(scope, body.seenSeq, payload.seenSeq);
      return { scopeKey: scope.scopeKey, seenSeq: after };
    } catch (cause) {
      return sendWorkItemError(reply, cause);
    }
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
