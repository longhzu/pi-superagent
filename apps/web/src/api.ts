import type {
  AgentNode, AssistantMessage, AssistantPlan, AssistantPlanEvent, AssistantPlanStep, AssistantSession, AssistantTaskStats,
  BackgroundJob, CheckRun, EvidenceRecord, FeatureFlags, MailboxInput, OutboxMessage,
  PendingAction, ProjectPolicy, ReleaseApproval, ReleaseApprovalCheck, ReviewerReport,
  RouterCheckpoint, RouterSession, SourceActionRecord, SourceEvent, SourceInboxEvent,
  SourceObservationRecord, SourceRuntimeSettings, Subscription, SystemBudgetSettings,
  SystemBudgetUsage, TaskEvent, ExecutorRun, TeamPlan, Thread, TicketDetail, TicketSummary,
  ProjectBrief, Trigger, UsageRecord,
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
  const body = await response.json() as { message?: string; error?: string } & T;
  if (!response.ok) throw new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
  return body;
}
