import type {
  AgentNode, AssistantMessage, AssistantPlan, AssistantPlanEvent, AssistantPlanStep, AssistantSession, AssistantTaskStats,
  BackgroundJob, CheckRun, EvidenceRecord, FeatureFlags, MailboxInput, OutboxMessage,
  PendingAction, ProjectPolicy, ReleaseApproval, ReleaseApprovalCheck, ReviewerReport,
  ReviewDescription,
  RouterCheckpoint, RouterSession, SourceActionRecord, SourceEvent, SourceInboxEvent,
  SourceObservationRecord, SourceRuntimeSettings, Subscription, SystemBudgetSettings,
  SystemBudgetUsage, TaskEvent, ExecutorRun, TeamPlan, Thread, TicketDetail, TicketSummary,
  ProjectBrief, Trigger, UsageRecord,
  WorkItemHomeResponse, WorkItemListPage, WorkItemDetailResponse,
} from "@superagent/contracts";

const CONTROL_PROTOCOL_VERSION = "0.2";
export interface Session { actor: string; csrf: string }
/** One Ticket's "why" chain, straight from the server's read-only aggregate. */
export interface WhyTrace {
  ticketId: string;
  sourceEvent: { id: string; sourceKind: string; sourceInstanceId: string; receivedAt: string; title?: string; body?: string } | null;
  sourceEventError: string | null;
  mandates: Array<{ id: string; contractHash: string; approvalHash: string; revokedAt: string | null; createdAt: string }>;
  chain: Array<{ ticketId: string; parentTicketId: string }>;
  chainTruncated: boolean;
  events: TaskEvent[];
  usage: UsageRecord[];
}
export interface Overview {
  tasks: TicketSummary[]; pendingActions: PendingAction[];
  limits: { maxQueued: number; maxWorkers: number; tokenLimit: number };
  protocolVersion: string; threads: Thread[]; inputs: MailboxInput[];
  router: { session: RouterSession; checkpoint: RouterCheckpoint | null; queued: number; processing: number };
  outbox: OutboxMessage[]; systemUsage: SystemBudgetUsage; features: FeatureFlags;
  /** New assistant home page enabled (server config AND assistant master flag). */
  assistantHomeV2: boolean;
  agents: { active: number; total: number };
  jobs: { active: number };
}
/** A release approval staged by an acceptance run, waiting for a person to authorise it in the Panel. */
export interface ReleaseProposal {
  id: string; fileName: string; note: string; alreadyGranted: boolean; problem: string | null;
  payload: {
    id?: string; scope?: string; requiredGateIds?: string[];
    evidence?: Array<{ gateId: string; evidencePath: string; sha256: string }>;
    expiresAt?: string;
  };
}
export interface ReleaseProposals {
  evidenceDir: string; requiredGateIds: string[]; proposals: ReleaseProposal[];
}
export interface Detail {
  ticket: TicketDetail; thread: Thread; sourceEvent: SourceEvent; events: TaskEvent[]; pendingActions: PendingAction[];
  usageRecords: UsageRecord[]; checkRuns: CheckRun[]; evidence: EvidenceRecord[]; reviewReport: ReviewerReport | null; changedFiles: string[];
  inputs: MailboxInput[]; triggers: Trigger[]; agentNodes: AgentNode[]; backgroundJobs: BackgroundJob[];
  teamPlans: TeamPlan[]; executorRuns: ExecutorRun[];
}
export interface Settings {
  protocolVersion: string;
  projects: ProjectPolicy[];
  model: { provider: string; name: string; roles: string[] };
  budget: { activeMinutes: number; repairRounds: number; tokenLimit: number; roleReservations: Record<string, number> };
  systemBudget: { settings: SystemBudgetSettings; usage: SystemBudgetUsage };
  features: FeatureFlags;
  executors: {
    defaultRootProfileId: string;
    defaultDelegatedProfileId: string;
    reviewerProfileId: string;
    codexCliPath: string;
    profiles: Array<{
      profileId: string; executorKind: string; purpose: string; riskTier: string;
      requestedModelAlias: string; resolvedProvider: string; resolvedModelId: string;
      requestedReasoning: string; effectiveReasoning: string; metered: boolean;
      status: "VERIFIED" | "UNVERIFIED" | "UNSUPPORTED"; adapterVersion: string;
    }>;
  };
  access: { bind: string; remoteWrite: boolean; productionAccess: boolean };
}
export interface RouterView {
  session: RouterSession; checkpoint: RouterCheckpoint | null;
  messages: Array<{ id: string; sequence: number; role: string; content: Record<string, unknown>; createdAt: string }>;
  context: Array<{ threadId: string; ticketId: string; title: string; state: string; goal: string | null; summary: string }>;
  queued: Trigger[]; failed: Trigger[];
}
export interface ThreadView extends Thread { subscription: Subscription | null; inputs: MailboxInput[]; triggers: Trigger[] }
export interface SourceView {
  settings: SourceRuntimeSettings[];
  events: SourceInboxEvent[];
  observations: SourceObservationRecord[];
  actions: SourceActionRecord[];
  releaseApprovals: ReleaseApproval[];
  autoGates: Record<string, ReleaseApprovalCheck>;
}

let csrf = "";
export function setCsrf(value: string): void { csrf = value; }

/** S49: the machine and slot view. Bound host is reported so a non-loopback bind cannot hide. */
export interface MachineView {
  local: { role: string; hostname: string; platform: string; dataDir: string; boundHost: string; port: number };
  daemons: Array<Record<string, unknown>>;
  daemonEnrolmentEnabled: boolean;
  slots: Array<{ slot: string; busy: boolean; agentNodeId: string | null; ticketId: string | null }>;
}

/** S50: watchdog incidents the operator has to be able to see and act on from the Panel. */
export interface IncidentView {
  incidents: Array<{
    id: string; ticketId: string; kind: string; severity: string; summary: string;
    status: string; safePaused: boolean; evidenceRefId: string | null; createdAt: string;
  }>;
}

/** Assistant types are re-exported so the page imports its API types from one place. */
export type { AssistantMessage, AssistantPlan, AssistantPlanEvent, AssistantPlanStep, AssistantSession, AssistantTaskStats, ProjectBrief };
/** A plan row from the list route carries its steps so the page needs one request per poll. */
export interface AssistantPlanWithSteps extends AssistantPlan { steps: AssistantPlanStep[] }
/** One record of the budget ledger: a refused reservation, or a call whose usage never arrived. */
export interface AssistantLedgerEntry {
  kind: "refusal" | "uncaptured_call";
  at: string;
  /** Only on a refusal: why it was refused. */
  reason?: string;
  /** Only on a refusal: how many tokens were asked for. */
  amount?: number;
  /** Only on a refusal: the ledger's own arithmetic line. */
  arithmetic?: string;
  /** Only on an uncaptured call: why the stream was cut. */
  capReason?: string;
  /** Only on an uncaptured call: characters seen before the cut. No token figure is ever invented. */
  charactersObserved?: number;
  requestId?: string;
  /** The system-usage category of the record. Assistant records carry "assistant". */
  category?: string | null;
}
/** Read-only view of the assistant's budget ledger (GET /api/assistant/ledger). */
export interface AssistantLedger {
  refusals: AssistantLedgerEntry[];
  uncapturedCalls: AssistantLedgerEntry[];
  /** How many records each bounded journal still holds; each journal keeps at most 64. */
  journalTruncated: { refusals: number; caps: number };
}
/** Per-project full-access grant and its bounded, audited activation history. */
export interface FullAccessGrant {
  projectId: string;
  enabled: boolean;
  epoch: number;
  autoStartCount: number;
  enabledBy: string | null;
  enabledAt: string | null;
  disabledBy: string | null;
  disabledAt: string | null;
  updatedAt: string;
}
export interface FullAccessAuditEntry {
  seq: number;
  projectId: string;
  ticketId: string | null;
  action: "ENABLED" | "DISABLED" | "AUTO_START" | "AUTO_START_REFUSED";
  actor: string;
  epoch: number;
  detail: string;
  createdAt: string;
}
export interface FullAccessView {
  grants: FullAccessGrant[];
  audit: FullAccessAuditEntry[];
}
/** The Panel password is sent only with this authenticated, CSRF-protected write. */
export function getFullAccess(): Promise<FullAccessView> {
  return api("/api/full-access");
}
export function setFullAccess(projectId: string, input: { enabled: boolean; secret: string }): Promise<{ grant: FullAccessGrant }> {
  return api(`/api/full-access/${encodeURIComponent(projectId)}`, { method: "POST", body: input });
}
export function listAssistantSessions(): Promise<{ sessions: AssistantSession[] }> {
  return api("/api/assistant/sessions");
}
export function openAssistantSession(input: { scope: AssistantSession["scope"]; projectId?: string | null }): Promise<{ session: AssistantSession }> {
  return api("/api/assistant/sessions", { method: "POST", body: input });
}
export function listAssistantMessages(sessionId: string): Promise<{ messages: AssistantMessage[] }> {
  return api(`/api/assistant/sessions/${encodeURIComponent(sessionId)}/messages`);
}
export function postAssistantMessage(sessionId: string, input: { content: string; idempotencyKey: string }): Promise<{ message: AssistantMessage; reply: AssistantMessage | null }> {
  return api(`/api/assistant/sessions/${encodeURIComponent(sessionId)}/messages`, { method: "POST", body: input });
}
/** Zero-token project summary. Without a projectId the server summarizes every registered project. */
export function getProjectBrief(projectId?: string | null): Promise<{ brief: ProjectBrief }> {
  return api(projectId ? `/api/assistant/brief?projectId=${encodeURIComponent(projectId)}` : "/api/assistant/brief");
}
/** Refused assistant reservations and assistant calls whose usage never arrived. Read-only. */
export function getAssistantLedger(): Promise<AssistantLedger> {
  return api("/api/assistant/ledger");
}
export function listAssistantPlans(projectId?: string | null): Promise<{ plans: AssistantPlanWithSteps[] }> {
  return api(projectId ? `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}` : "/api/assistant/plans");
}
export function getAssistantPlan(id: string): Promise<{ plan: AssistantPlan; steps: AssistantPlanStep[]; events: AssistantPlanEvent[] }> {
  return api(`/api/assistant/plans/${encodeURIComponent(id)}`);
}
export function cancelAssistantPlan(id: string): Promise<{ plan: AssistantPlan; skippedSteps: number; steps: AssistantPlanStep[] }> {
  return api(`/api/assistant/plans/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} });
}
export function getAssistantStats(projectId?: string | null): Promise<{ stats: AssistantTaskStats }> {
  return api(projectId ? `/api/assistant/stats?projectId=${encodeURIComponent(projectId)}` : "/api/assistant/stats");
}
/** Toggle one Feature Flag. The server keeps the same CSRF/Origin/session guards as every other Panel write. */
export function setFeatureFlag(name: string, enabled: boolean): Promise<{ features: FeatureFlags }> {
  return api(`/api/features/${encodeURIComponent(name)}`, { method: "POST", body: { enabled } });
}

/** P0-052: read-only client for the new assistant-home endpoints, typed by the shared DTOs. */
export interface AssistantHomeQuery {
  projectId?: string;
  sessionId?: string;
  focusId?: string;
  period?: "today" | "week" | "lastWeek" | "month" | "custom";
}
export interface AssistantWorkItemsQuery {
  projectId?: string;
  sessionId?: string;
  role?: "owner" | "participant" | "project";
  metric?: "created" | "accepted" | "participated" | "current";
  period?: "today" | "week" | "lastWeek" | "month" | "custom";
  from?: string;
  to?: string;
  state?: string;
  q?: string;
  snapshot?: string;
  cursor?: string;
  limit?: number;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  // encodeURIComponent keeps spaces as %20, matching the existing brief-URL convention.
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

export function getAssistantHome(query: AssistantHomeQuery = {}): Promise<WorkItemHomeResponse> {
  return api<WorkItemHomeResponse>(`/api/assistant/home${buildQuery({ ...query })}`);
}

export function getAssistantWorkItems(query: AssistantWorkItemsQuery = {}): Promise<WorkItemListPage & { snapshot: string }> {
  return api<WorkItemListPage & { snapshot: string }>(`/api/assistant/work-items${buildQuery({ ...query })}`);
}

export function getAssistantWorkItem(id: string, query: { afterSeq?: number; limit?: number } = {}): Promise<WorkItemDetailResponse> {
  return api<WorkItemDetailResponse>(`/api/assistant/work-items/${encodeURIComponent(id)}${buildQuery({ ...query })}`);
}

export function postAssistantReadCursor(input: { scopeKey: string; seenSeq: number; snapshot: string }): Promise<{ scopeKey: string; seenSeq: number }> {
  return api<{ scopeKey: string; seenSeq: number }>("/api/assistant/read-cursor", { method: "POST", body: input });
}

/** P1-011: server-computed stop preview for a work item. */
export function getStopPreview(itemId: string): Promise<import("@superagent/contracts").StopPreview> {
  return api<import("@superagent/contracts").StopPreview>(`/api/assistant/work-items/${encodeURIComponent(itemId)}/stop-preview`);
}

/** P1-011: the server's stop execution result and per-ticket receipts. */
export interface StopExecutionResult {
  ok: boolean;
  stillRunning: number;
  fullyCancelled: boolean;
  cancelledSteps: number;
  reason: string | null;
}
export interface StopTicketOutcome {
  ticketId: string;
  result: "stopped" | "processing" | "failed" | "unknown";
  note: string | null;
}

export interface StopConfirmationInput {
  revision: number;
  mode: "stopFurtherDispatch" | "stopIncludingInFlight";
  ticketIds: string[];
  confirmToken: string;
}

/** P1-011: confirm and execute a stop bound to a revision, mode and ticket set. */
export function confirmStop(itemId: string, input: StopConfirmationInput): Promise<{ execution: StopExecutionResult; outcomes: StopTicketOutcome[]; replayed?: boolean }> {
  return api<{ execution: StopExecutionResult; outcomes: StopTicketOutcome[]; replayed?: boolean }>(`/api/assistant/work-items/${encodeURIComponent(itemId)}/stop`, { method: "POST", body: input });
}

/** P1-010: explicitly retry only failed/unknown per-ticket stop receipts from the same confirmation. */
export function retryStop(itemId: string, input: StopConfirmationInput): Promise<{ outcomes: StopTicketOutcome[]; retryableBefore: string[] }> {
  return api<{ outcomes: StopTicketOutcome[]; retryableBefore: string[] }>(
    `/api/assistant/work-items/${encodeURIComponent(itemId)}/stop/retry`,
    { method: "POST", body: input },
  );
}

/** P2-010: a feedback draft entry held for the user's confirmation. */
export interface FeedbackDraftEntry {
  noteId: string;
  version: number;
  body: string;
  source: string;
  included: boolean;
  staleReason: string | null;
}
export interface FeedbackDraft {
  id: string;
  itemId: string;
  projectId: string;
  actor: string;
  candidate: string;
  entries: FeedbackDraftEntry[];
  createdAt: string;
  updatedAt: string;
}

/** P2-003..012: the server-owned review session and its read-only context for one work item. */
export interface ReviewSessionRecord {
  id: string;
  itemId: string;
  ticketId: string;
  projectId: string;
  actor: string;
  hostId: string;
  workspaceId: string;
  baseCommit: string;
  /** The current/final Git commit for display; uncommitted candidates also bind a fingerprint. */
  finalHead: string;
  finalTree: string | null;
  /** Stable candidate identity used by annotations, drafts and submissions. */
  candidateKey: string;
  candidateKind: "committed" | "uncommitted";
  baseTree: string | null;
  workspaceFingerprint: string | null;
  files: string[];
  descriptionVersion: number;
  status: "current" | "stale" | "closed";
  createdAt: string;
}

export interface ReviewTicketRef {
  ticketId: string;
  state: string;
  role: string;
  attempt: number;
}

export interface ReviewAnnotationRelocation {
  relocatedLineStart: number | null;
  relocatedLineEnd: number | null;
  reason: string | null;
  multipleCandidates: boolean;
}

export interface ReviewAnnotation {
  id: string;
  noteId: string;
  version: number;
  ticketId: string;
  candidate: string;
  file: string;
  lineStart: number;
  lineEnd: number;
  body: string;
  source: string;
  createdAt: string;
  staleReason: string | null;
  relocation: ReviewAnnotationRelocation | null;
}

export interface ReviewAnnotationImportDraft {
  noteId: string;
  version: number;
  file: string;
  lineRange: { start: number; end: number };
  body: string;
  source: string;
  createdAt: string;
}

export interface ReviewAnnotationImportResult {
  ok: boolean;
  reason: string | null;
  id: string | null;
  duplicate: boolean;
}

export interface ReviewManualOpenPlan {
  description: string;
  steps: string[];
  directoryReference: string;
  candidateLabel: string;
}

export interface ReviewAuditEntry {
  key: string;
  kind: "annotation_imported" | "feedback_confirmed" | "feedback_submitted" | "rework_linked";
  itemId: string;
  projectId: string;
  ticketId: string | null;
  noteId: string | null;
  candidate: string | null;
  actor: string | null;
  at: string;
  reason: string | null;
}

export interface ReviewAuditPage {
  entries: ReviewAuditEntry[];
  nextCursor: string | null;
  total: number;
}

export interface ReviewContext {
  itemId: string;
  revision: number | null;
  tickets: ReviewTicketRef[];
  defaultTicketId: string | null;
  sessions: ReviewSessionRecord[];
  session: ReviewSessionRecord | null;
  annotations: ReviewAnnotation[];
  draft: FeedbackDraft | null;
  description: ReviewDescription | null;
  manualOpen: ReviewManualOpenPlan | null;
  audit: ReviewAuditPage;
}

export interface ReviewContextQuery {
  sessionId?: string | null;
  ticketId?: string | null;
}

export interface ReviewAuditQuery {
  afterKey?: string | null;
  limit?: number;
}

/** P2-003..012: read the scoped review context. This is a GET and never registers a session. */
export function getReviewContext(itemId: string, query: ReviewContextQuery = {}): Promise<ReviewContext> {
  return api<ReviewContext>(
    `/api/assistant/work-items/${encodeURIComponent(itemId)}/review${buildQuery({
      sessionId: query.sessionId ?? undefined,
      ticketId: query.ticketId ?? undefined,
    })}`,
  );
}

/** P2-003: explicitly register or replay the current candidate's review session for one Ticket. */
export function createReviewSession(itemId: string, ticketId: string): Promise<{ session: ReviewSessionRecord; duplicate: boolean }> {
  return api<{ session: ReviewSessionRecord; duplicate: boolean }>(
    `/api/assistant/work-items/${encodeURIComponent(itemId)}/review-sessions`,
    { method: "POST", body: { ticketId } },
  );
}

/** P2-010: save a feedback draft; the system stores it but never auto-sends it to a Worker. */
export function saveFeedbackDraft(input: {
  itemId: string;
  sessionId: string;
  candidate?: string;
  entries: FeedbackDraftEntry[];
}): Promise<{ draft: FeedbackDraft }> {
  return api<{ draft: FeedbackDraft }>("/api/assistant/feedback-draft", { method: "POST", body: input });
}

/** P2-011: one user-confirmed feedback submission, idempotent on the server. */
export interface ReviewFeedbackSubmitResult {
  ok: boolean;
  reason: string | null;
  inputId: string | null;
  reworkTicketId: string | null;
  duplicate: boolean;
  noteIds: string[];
}

export function submitReviewFeedback(itemId: string, input: {
  revision: number;
  ticketId: string;
  reviewSessionId: string;
  candidate: string;
  entries: FeedbackDraftEntry[];
}): Promise<{ result: ReviewFeedbackSubmitResult }> {
  return api<{ result: ReviewFeedbackSubmitResult }>(
    `/api/assistant/work-items/${encodeURIComponent(itemId)}/feedback-submit`,
    { method: "POST", body: input },
  );
}

/** P2-008: explicitly import one validated annotation draft into the current review session. */
export function importReviewAnnotation(
  itemId: string,
  sessionId: string,
  draft: ReviewAnnotationImportDraft,
): Promise<{ import: ReviewAnnotationImportResult }> {
  return api<{ import: ReviewAnnotationImportResult }>(
    `/api/assistant/work-items/${encodeURIComponent(itemId)}/review-annotations`,
    { method: "POST", body: { sessionId, draft } },
  );
}

/** P2-009: explicitly accept a provably relocated line range, producing a new note version. */
export interface ReviewRelocateResult {
  relocation: { ok: boolean; reason: string | null; id: string | null; duplicate: boolean };
  noteId: string;
  version: number;
}

export function relocateReviewAnnotation(itemId: string, annotationId: string, sessionId: string): Promise<ReviewRelocateResult> {
  return api<ReviewRelocateResult>(
    `/api/assistant/work-items/${encodeURIComponent(itemId)}/review-annotations/${encodeURIComponent(annotationId)}/relocate`,
    { method: "POST", body: { sessionId } },
  );
}

/** P2-012: read-only, cursor-paginated review audit timeline. */
export function getReviewAudit(itemId: string, query: ReviewAuditQuery = {}): Promise<ReviewAuditPage> {
  return api<ReviewAuditPage>(
    `/api/assistant/work-items/${encodeURIComponent(itemId)}/review-audit${buildQuery({
      afterKey: query.afterKey ?? undefined,
      limit: query.limit,
    })}`,
  );
}

/** A non-2xx response with its stable server code and structured payload (for stale previews). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T>(url: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = options.method ?? "GET";
  const hasBody = !["GET", "HEAD"].includes(method);
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: {
      ...(hasBody ? { "content-type": "application/json" } : {}),
      ...(hasBody ? { "x-csrf-token": csrf } : {}),
      "x-superagent-protocol": CONTROL_PROTOCOL_VERSION,
    },
    ...(hasBody ? { body: JSON.stringify(options.body ?? {}) } : {}),
  });
  if (response.status === 401 && !url.includes("/auth/")) window.dispatchEvent(new Event("superagent-unauthorized"));
  const body = await response.json() as { message?: string; error?: string | { code?: string; message?: string } } & T;
  if (!response.ok) {
    // The new assistant-home routes return { error: { code, message } }; older routes return a
    // bare message or error string. Both are surfaced; neither is swallowed into a false success.
    const structured = typeof body.error === "object" && body.error !== null ? body.error.message : undefined;
    const code = typeof body.error === "object" && body.error !== null ? body.error.code ?? null : null;
    throw new ApiError(
      body.message ?? structured ?? (typeof body.error === "string" ? body.error : undefined) ?? `HTTP ${response.status}`,
      response.status,
      code,
      body,
    );
  }
  return body;
}
