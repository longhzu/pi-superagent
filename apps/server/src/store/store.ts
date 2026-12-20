import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type {
  AgentCapability,
  AgentMode,
  AgentNode,
  AgentNodeState,
  AgentReport,
  AgentRole,
  Assignment,
  AssistantMessage,
  AssistantPlan,
  AssistantPlanEvent,
  AssistantPlanStatus,
  AssistantPlanStep,
  AssistantSession,
  AssistantStepPurpose,
  AssistantStepStatus,
  AssistantTaskStats,
  BackgroundJob,
  BackgroundJobState,
  BudgetUsage,
  CheckRun,
  ControlOperation,
  ControlOperationState,
  ChainValidation,
  EvidenceRecord,
  ExecutorKind,
  ExecutorProfileSnapshot,
  ExecutorRun,
  FeatureFlags,
  FollowUpLink,
  InputState,
  MailboxInput,
  Mandate,
  Incident,
  IncidentKind,
  IncidentSeverity,
  IncidentStatus,
  CompactionPlan,
  MemoryCompaction,
  MemoryActorRole,
  MemoryChainStep,
  MemoryDataCategory,
  MemoryObjectType,
  MemoryRef,
  MemoryRecallScope,
  OutboxMessage,
  OutboxState,
  OutboxTarget,
  PendingAction,
  ProjectBrief,
  RepairAttempt,
  ReleaseApproval,
  ReleaseApprovalCheck,
  ReleaseApprovalEvidence,
  ReviewerReport,
  RouterCheckpoint,
  RouterMessage,
  RouterSession,
  SourceActionRecord,
  SourceCursor,
  SourceEvaluationFailureRecord,
  SourceEvent,
  SourceInboxEvent,
  SourceKind,
  SourceMode,
  SourceObservationRecord,
  SourceProgramFilterAudit,
  SourceRuntimeSettings,
  SourceSemanticFilterAudit,
  Subscription,
  SystemBudgetSettings,
  SystemBudgetUsage,
  SystemUsageRecord,
  TaskEvent,
  TaskProposal,
  TeamCompletionState,
  TeamPlan,
  TeamPlanState,
  TeamStep,
  TeamStepPurpose,
  TeamStepState,
  Thread,
  TicketState,
  Trigger,
  TriggerState,
  TicketDetail,
  TicketSummary,
  UsageRecord,
} from "@superagent/contracts";
import { canonicalJson, sha256, SOURCE_KINDS, SOURCE_MODES, WORK_ITEM_ORIGIN_KINDS } from "@superagent/contracts";

/** P0-013: raw work-item ledger records (storage shape, not the transport DTO). */
export interface WorkItemRecord {
  id: string;
  projectId: string;
  ownerActor: string | null;
  originKind: string;
  originKey: string;
  title: string;
  originalRequest: string | null;
  sourceMessageId: string | null;
  createdAt: string;
}

export interface WorkItemRevisionRecord {
  itemId: string;
  revision: number;
  planId: string | null;
  goal: string;
  acceptance: string[];
  createdAt: string;
  changeReason: string | null;
}

/** P1-003: a recoverable ambiguous-goal draft (storage shape, not the transport DTO). */
export interface GoalDraftRecord {
  id: string;
  sessionId: string;
  projectId: string | null;
  actor: string;
  originalRequest: string;
  question: string;
  status: "OPEN" | "ANSWERED" | "CANCELLED";
  createdAt: string;
  updatedAt: string;
}

interface GoalDraftRow {
  id: string;
  session_id: string;
  project_id: string | null;
  actor: string;
  original_request: string;
  question: string;
  status: "OPEN" | "ANSWERED" | "CANCELLED";
  created_at: string;
  updated_at: string;
}

function rowToGoalDraft(row: GoalDraftRow): GoalDraftRecord {
  return {
    id: row.id, sessionId: row.session_id, projectId: row.project_id, actor: row.actor,
    originalRequest: row.original_request, question: row.question, status: row.status,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** P1-007: the persisted stop confirmation binding (storage shape, not the transport DTO). */
export interface StopConfirmationRecord {
  id: string;
  itemId: string;
  revision: number;
  mode: "stopFurtherDispatch" | "stopIncludingInFlight";
  ticketIds: string[];
  confirmToken: string;
  actor: string;
  createdAt: string;
}

interface StopConfirmationRow {
  id: string;
  item_id: string;
  revision: number;
  mode: "stopFurtherDispatch" | "stopIncludingInFlight";
  ticket_ids_json: string;
  confirm_token: string;
  actor: string;
  created_at: string;
}

function rowToStopConfirmation(row: StopConfirmationRow): StopConfirmationRecord {
  return {
    id: row.id, itemId: row.item_id, revision: row.revision, mode: row.mode,
    ticketIds: JSON.parse(row.ticket_ids_json) as string[],
    confirmToken: row.confirm_token, actor: row.actor, createdAt: row.created_at,
  };
}

/** P1-013: the frozen candidate set at the start of an overall acceptance (storage shape). */
export interface OverallAcceptanceFreezeRecord {
  id: string;
  itemId: string;
  revision: number;
  candidateJson: string;
  frozenAt: string;
}

interface OverallAcceptanceFreezeRow {
  id: string;
  item_id: string;
  revision: number;
  candidate_json: string;
  frozen_at: string;
}

function rowToFreeze(row: OverallAcceptanceFreezeRow): OverallAcceptanceFreezeRecord {
  return { id: row.id, itemId: row.item_id, revision: row.revision, candidateJson: row.candidate_json, frozenAt: row.frozen_at };
}

/** P2-003: one review session per ticket candidate commit (storage shape, not the transport DTO). */
export interface ReviewSessionRecord {
  id: string;
  itemId: string;
  ticketId: string;
  projectId: string;
  actor: string;
  hostId: string;
  workspaceId: string;
  baseCommit: string;
  /** The current commit (for an uncommitted candidate) or frozen final commit. */
  finalHead: string;
  finalTree: string | null;
  /**
   * Storage identity of the exact review candidate. It equals finalHead for committed candidates
   * and the persisted workspaceFingerprint for uncommitted candidates.
   */
  candidateKey: string;
  candidateKind: "committed" | "uncommitted";
  baseTree: string | null;
  workspaceFingerprint: string | null;
  files: string[];
  descriptionVersion: number;
  status: "current" | "stale" | "closed";
  createdAt: string;
}

interface ReviewSessionRow {
  id: string;
  item_id: string;
  ticket_id: string;
  project_id: string;
  actor: string;
  host_id: string;
  workspace_id: string;
  base_commit: string;
  final_head: string;
  head_commit: string | null;
  final_tree: string | null;
  candidate_kind: "committed" | "uncommitted";
  base_tree: string | null;
  workspace_fingerprint: string | null;
  files_json: string | null;
  description_version: number;
  status: "current" | "stale" | "closed";
  created_at: string;
}

function isSafeReviewFile(file: string): boolean {
  return Boolean(file)
    && file.length <= 500
    && !file.includes("\0")
    && !file.includes("\\")
    && !file.startsWith("/")
    && !/^[a-zA-Z]:/.test(file)
    && !file.split("/").some((part) => !part || part === "." || part === "..");
}

function rowToReviewSession(row: ReviewSessionRow): ReviewSessionRecord {
  let files: string[] = [];
  if (row.files_json) {
    try {
      const parsed = JSON.parse(row.files_json);
      if (Array.isArray(parsed)) files = parsed.filter((value): value is string => typeof value === "string");
    } catch {
      files = [];
    }
  }
  return {
    id: row.id, itemId: row.item_id, ticketId: row.ticket_id, projectId: row.project_id, actor: row.actor,
    hostId: row.host_id, workspaceId: row.workspace_id, baseCommit: row.base_commit,
    finalTree: row.final_tree, candidateKind: row.candidate_kind, descriptionVersion: Number(row.description_version),
    status: row.status, createdAt: row.created_at,
    finalHead: row.head_commit ?? row.final_head,
    candidateKey: row.final_head,
    baseTree: row.base_tree, workspaceFingerprint: row.workspace_fingerprint, files,
  };
}

/** P2-010: a feedback draft held for the user's confirmation (storage shape, not the transport DTO). */
export interface FeedbackDraftEntry {
  noteId: string;
  version: number;
  body: string;
  source: string;
  included: boolean;
  staleReason: string | null;
}

export interface FeedbackDraftRecord {
  id: string;
  itemId: string;
  projectId: string;
  actor: string;
  candidate: string;
  entries: FeedbackDraftEntry[];
  createdAt: string;
  updatedAt: string;
}

interface FeedbackDraftRow {
  id: string;
  item_id: string;
  project_id: string;
  actor: string;
  candidate: string;
  entries_json: string;
  created_at: string;
  updated_at: string;
}

function rowToFeedbackDraft(row: FeedbackDraftRow): FeedbackDraftRecord {
  return {
    id: row.id, itemId: row.item_id, projectId: row.project_id, actor: row.actor, candidate: row.candidate,
    entries: JSON.parse(row.entries_json) as FeedbackDraftEntry[],
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
import { MIGRATIONS } from "./schema.js";
import { BUDGET_POLICY, describeTokenRefusal, reserveTokenDecision, settleTokenDecision, type BudgetRole } from "../domain/policy.js";

// The budget roles and the model roles are the same vocabulary. Stating the mapping, rather than trusting it,
// means a new ModelRole fails to compile here instead of falling through to some ceiling at the fence.
const ROLE_ALIGNMENT: Record<UsageRecord["role"], BudgetRole> = { Router: "Router", Worker: "Worker", Reviewer: "Reviewer" };
void ROLE_ALIGNMENT;

interface TaskRow {
  id: string; source_event_id: string; project_id: string; request_text: string; state: TicketState;
  proposal_json: string | null; contract_hash: string | null; approval_hash: string | null;
  base_commit: string | null; workspace_path: string | null; active_assignment_id: string | null;
  chain_hops: number;
  failure_reason: string | null; created_at: string; updated_at: string;
}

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

export interface FullAccessAudit {
  seq: number;
  projectId: string;
  ticketId: string | null;
  action: "ENABLED" | "DISABLED" | "AUTO_START" | "AUTO_START_REFUSED";
  actor: string;
  epoch: number;
  detail: string;
  createdAt: string;
}

const ACTIVE = ["PREPARING", "RUNNING", "WAITING_USER", "VERIFYING", "REVIEWING"];

/**
 * How many Follow-up generations one Ticket may sit above before a person has to intervene. The limit exists so
 * a source that repeatedly disagrees with the ledger cannot keep spawning Tickets forever; reaching it is a
 * deliberate stop, and resetChainHops is the only way past it.
 */
export const CHAIN_HOP_LIMIT = 8;
// Agent nodes that are finished, in the sense that a second terminal decision about them must be refused
// rather than applied. INTERRUPTED is deliberately absent: it is a pause, not a verdict, and a verified
// report is allowed to resolve it.
const TERMINAL_AGENT_STATES: readonly AgentNodeState[] = ["COMPLETED", "FAILED", "CANCELLED"];
const AGENT_CAPABILITIES: readonly AgentCapability[] = [
  "context:read",
  "team:plan",
  "team:status",
  "delivery:request",
  "agent:delegate:read_only",
  "agent:delegate:write",
  "workspace:write",
  "command:run",
];
const AGENT_CAPABILITY_SET = new Set<AgentCapability>(AGENT_CAPABILITIES);

/**
 * High-risk approvals are attributed to a human principal. The four in-process roles can request work but
 * must never be recorded as the approver, because that would let a component that holds the store grant
 * itself authority - the S38 gate driver found an Outbox approval accepting "Watchdog" as approver.
 */
const MACHINE_APPROVAL_PRINCIPALS = new Set(["router", "worker", "reviewer", "watchdog"]);
/** The only machine identity permitted to approve a full-access start, never release/reset/Outbox actions. */
export const FULL_ACCESS_AUTO_PRINCIPAL = "完全访问自动批准";

/**
 * The human operator allowlist. Operator ruling of 2026-12-02 (CARD-CHAIN-RESET-PRINCIPAL-SCOPE) closed this
 * as an allowlist rather than a denylist, because the denylist could not hold the boundary it claimed: it
 * named the four in-process roles and admitted everything else, so `pi-worker` - an OS account the WorkerAgent
 * really runs as - could reset a chain leash and approve an Outbox action. "Not one of four role names" is not
 * evidence of a human. Everything below is a named operator identity that a human brings to the Panel or to an
 * acceptance driver; adding a new one is a deliberate code change, not an environment variable a process could
 * set for itself.
 */
export const HUMAN_APPROVAL_PRINCIPALS = Object.freeze([
  "Administrator",            // the Panel's own operator identity (PanelAuth default principal)
  "Acceptance Administrator", // acceptance drivers acting as the operator on an isolated plane
  "Acceptance",               // target acceptance probes, same standing
  "Rehearsal Fixture",        // M3 rehearsal stand-in for the operator
  "Fixture Precondition Administrator", // the M3 harness precondition, standing for the human who set it up
  "Human Reviewer",           // M3 harness reviewer acting as the approving human
  "operator@local",           // M6 restart driver's operator identity
]);
const HUMAN_APPROVAL_SET = new Set(HUMAN_APPROVAL_PRINCIPALS.map((name) => name.toLowerCase()));

function assertHumanApprovalPrincipal(principal: string, kind: string): void {
  const trimmed = principal.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "") {
    throw new Error(`${kind} requires a named human principal; an empty principal is not one.`);
  }
  if (MACHINE_APPROVAL_PRINCIPALS.has(normalized)) {
    throw new Error(`${kind} must be approved by a human principal, not the in-process role ${trimmed}.`);
  }
  if (!HUMAN_APPROVAL_SET.has(normalized)) {
    throw new Error(
      `${kind} requires a principal on the human operator allowlist (${HUMAN_APPROVAL_PRINCIPALS.join(", ")}); `
      + `${trimmed} is not on it. In-process roles and OS or service accounts such as pi-worker are refused by design.`,
    );
  }
}
export interface FullAccessStartAuthorization {
  contract: import("@superagent/contracts").TaskContract;
  grant: FullAccessGrant;
}
export const SOURCE_AUTO_REQUIRED_GATES = ["S43", "S44", "S45", "S46", "S47", "S48"] as const;

// Bounded append-only journals behind getBudgetLedger(). Refusals and capped calls only: reserving and
// settling already live in their own tables, and journaling 2,400 reservations an hour would trade a
// measurable soak's latency for nothing.
const REFUSAL_JOURNAL_KEY = "budget_ledger_refusals";
const CAP_JOURNAL_KEY = "budget_ledger_caps";
const REFUSAL_JOURNAL_LIMIT = 64;
const CAP_JOURNAL_LIMIT = 64;
// The assistant's usage is booked against the shared system budget, the same daily and weekly limits as every
// other system category (project owner ruling of 2026-12-13; it replaces the separate assistant limits the
// proposal's section 3.6 asked for). The category name is still recorded so its spend can be shown apart.
export const ASSISTANT_BUDGET_CATEGORY = "assistant";

/** Terminal Tickets are never revived: no follow-up Input and no new Follow-up round binds to them. */
export const TERMINAL_TICKET_STATES = [
  "DELIVERED", "FAILED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED",
] as const;

/** Every legal assistant plan step status, in the order the state machine advances through them. */
export const ASSISTANT_STEP_STATUSES: readonly AssistantStepStatus[] = [
  "PENDING", "READY", "AWAITING_APPROVAL", "WAITING_CLARIFICATION", "RUNNING", "SUCCEEDED", "FAILED", "SKIPPED",
];

function standardCapabilities(mode: AgentMode): {
  selfCapabilities: AgentCapability[];
  delegationCapabilities: AgentCapability[];
} {
  if (mode === "write") {
    return {
      selfCapabilities: ["context:read", "workspace:write", "command:run", "agent:delegate:read_only", "agent:delegate:write"],
      delegationCapabilities: ["context:read", "workspace:write", "command:run"],
    };
  }
  return {
    selfCapabilities: ["context:read", "agent:delegate:read_only"],
    delegationCapabilities: ["context:read"],
  };
}

function coordinatorCapabilities(): {
  selfCapabilities: AgentCapability[];
  delegationCapabilities: AgentCapability[];
} {
  return {
    selfCapabilities: [
      "context:read",
      "team:plan",
      "team:status",
      "delivery:request",
      "agent:delegate:read_only",
      "agent:delegate:write",
    ],
    delegationCapabilities: ["context:read", "workspace:write", "command:run"],
  };
}

function normalizeCapabilities(input: AgentCapability[]): AgentCapability[] {
  for (const capability of input) {
    if (!AGENT_CAPABILITY_SET.has(capability)) throw new Error(`Unknown Agent capability: ${capability}`);
  }
  return [...new Set(input)].sort();
}

export class Store {
  readonly db: DatabaseSync;
  private transactionDepth = 0;
  private readOnlyDepth = 0;
  /** True while a read-only snapshot callback is running; write transactions refuse inside it. */
  get inReadSnapshot(): boolean { return this.readOnlyDepth > 0; }
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    try {
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private closed = false;
  close(): void { if (this.closed) return; this.closed = true; this.db.close(); }
  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    const applied = this.db.prepare("SELECT version FROM schema_migrations").all() as unknown as Array<{ version: number }>;
    const versions = new Set(applied.map((row) => Number(row.version)));
    for (const migration of MIGRATIONS) {
      if (versions.has(migration.version)) continue;
      this.transaction(() => {
        this.db.exec(migration.sql);
        this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
      });
    }
  }
  transaction<T>(fn: () => T): T {
    if (this.readOnlyDepth > 0 && this.transactionDepth === 0) {
      throw new Error("A write transaction cannot start inside a read-only snapshot.");
    }
    if (this.transactionDepth > 0) {
      const savepoint = `superagent_sp_${this.transactionDepth}`;
      this.db.exec(`SAVEPOINT ${savepoint};`);
      this.transactionDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${savepoint};`);
        return result;
      } catch (error) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
        throw error;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.transactionDepth += 1;
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  /**
   * P0-029: one consistent read-only snapshot for a query aggregate. Uses a deferred
   * transaction (never BEGIN IMMEDIATE), so a slow read does not hold the write lock and
   * unrelated writes keep flowing. The callback sees every table at the same asOf and
   * business watermark; a write transaction started inside it is refused, and the
   * connection stays usable after an error.
   */
  readSnapshot<T>(fn: () => T): T {
    // Nested reads reuse the outer snapshot; a read inside a write transaction is already covered.
    if (this.readOnlyDepth > 0 || this.transactionDepth > 0) return fn();
    this.db.exec("BEGIN DEFERRED;");
    this.readOnlyDepth += 1;
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* the connection must stay usable */ }
      throw error;
    } finally {
      this.readOnlyDepth -= 1;
    }
  }
  receiveEvent(event: SourceEvent): TicketSummary {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT task_id FROM source_events WHERE id=?").get(event.id) as { task_id?: string } | undefined;
      if (existing?.task_id) return this.getTask(existing.task_id);
      const queued = this.db.prepare("SELECT COUNT(*) AS count FROM triggers WHERE state IN ('QUEUED','PROCESSING')").get() as { count: number };
      const settings = this.getSystemBudgetSettings();
      if (Number(queued.count) >= settings.backpressureLimit) throw new Error("ROUTER_QUEUE_FULL");
      const ticketId = `T-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
      this.db.prepare("INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES (?, ?, ?, ?, ?)")
        .run(event.id, event.sourceInstanceId, JSON.stringify(event), event.receivedAt, ticketId);
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO tasks(id, source_event_id, project_id, request_text, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'DRAFT', ?, ?)`).run(ticketId, event.id, event.sourceInstanceId, event.requestText, now, now);
      const threadId = `TH-${event.id}`;
      const triggerId = `TR-${event.id}`;
      const dedupKey = `${event.sourceKind}:${event.sourceInstanceId}:${event.id}`;
      this.db.prepare(`INSERT INTO threads(id, source_kind, source_instance_id, external_key, project_id, ticket_id, title, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`)
        .run(threadId, event.sourceKind, event.sourceInstanceId, event.id, event.sourceInstanceId, ticketId, event.requestText.slice(0, 200), now, now);
      this.db.prepare(`INSERT INTO triggers(id, thread_id, source_event_id, ticket_id, dedup_key, priority, state, attempts, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 100, 'QUEUED', 0, ?, ?)`)
        .run(triggerId, threadId, event.id, ticketId, `trigger:${dedupKey}`, now, now);
      this.db.prepare(`INSERT INTO subscriptions(id, thread_id, ticket_id, active, created_at)
        VALUES (?, ?, ?, 1, ?)`).run(`SUB-${event.id}`, threadId, ticketId, now);
      this.db.prepare(`INSERT INTO inputs(id, ticket_id, thread_id, trigger_id, dedup_key, body, priority, state,
        delivery_attempt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 100, 'ASSIGNED', 0, ?, ?)`)
        .run(`IN-${event.id}`, ticketId, threadId, triggerId, `input:${dedupKey}`, event.requestText, now, now);
      this.appendEvent(ticketId, { type: "source_received", message: "Local Panel source event accepted." });
      // P0-015: when the event carries trusted internal plan context, bind the new Ticket to the
      // work item in the same transaction. The binding re-validates plan, step and project against
      // the database; client metadata alone never decides ownership.
      const metadata = event.metadata as Record<string, unknown> | undefined;
      const planId = typeof metadata?.planId === "string" ? metadata.planId : null;
      const stepId = typeof metadata?.stepId === "string" ? metadata.stepId : null;
      if (planId && stepId) {
        this.bindPlanStepTicket({ ticketId, planId, stepId, projectId: event.sourceInstanceId });
      } else {
        // P0-016: a direct creation (task page or assistant) registers one standalone work item
        // in the same transaction. The actor is the server-confirmed session actor for local_panel
        // events; external events reach the ledger through routeSourceEvent and cannot claim an
        // owner here. Undecomposed standalone items get no invented steps.
        const registered = this.registerWorkItem({
          projectId: event.sourceInstanceId,
          originKind: "source_event",
          originKey: event.id,
          title: event.requestText.slice(0, 200),
          originalRequest: event.requestText,
          ownerActor: event.actor.id,
          goal: event.requestText.slice(0, 2000),
          acceptance: [],
        });
        // P0-021: the standalone Ticket maps to its item so delivery and invalidation facts
        // can reach the unified stream. role='standalone', no invented steps.
        this.db.prepare(`INSERT INTO work_item_tickets(ticket_id, item_id, revision, step_id, role, attempt, created_at)
          VALUES (?, ?, ?, NULL, 'standalone', 1, ?)`).run(ticketId, registered.item.id, registered.revision.revision, now);
      }
      return this.getTask(ticketId);
    });
  }

  /**
   * P0-017: append one work-item event with a monotonic seq. The unique
   * (source_kind, source_id, kind) key makes a replay of the same source write exactly once.
   * The payload is structured facts only: no secrets, full logs or model reasoning.
   */
  appendWorkItemEvent(input: {
    itemId: string; revision: number; kind: string; occurredAt?: string;
    sourceKind: string; sourceId: string; actor?: string | null;
    payload?: Record<string, unknown> | null;
  }): { seq: number; duplicate: boolean } {
    return this.transaction(() => {
      const item = this.getWorkItem(input.itemId);
      if (!item) throw new Error(`Work item not found: ${input.itemId}`);
      if (!input.kind || input.kind.length > 100) throw new Error("Work-item event kind must be 1-100 characters.");
      if (!input.sourceKind || !input.sourceId) throw new Error("Work-item event requires a source kind and id.");
      const payloadJson = input.payload === undefined || input.payload === null ? null : JSON.stringify(input.payload);
      if (payloadJson !== null && payloadJson.length > 4000) throw new Error("Work-item event payload must be at most 4000 characters.");
      const now = input.occurredAt ?? new Date().toISOString();
      const existing = this.db.prepare(
        "SELECT seq FROM work_item_events WHERE source_kind=? AND source_id=? AND kind=?",
      ).get(input.sourceKind, input.sourceId, input.kind) as unknown as { seq: number } | undefined;
      if (existing) return { seq: Number(existing.seq), duplicate: true };
      const result = this.db.prepare(`INSERT INTO work_item_events(item_id, revision, actor, kind, occurred_at, source_kind, source_id, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.itemId, input.revision, input.actor ?? null, input.kind, now, input.sourceKind, input.sourceId, payloadJson);
      const seq = Number(result.lastInsertRowid);
      // P1-018: the event insert and actionable panel-notification enqueue are one atomic unit.
      // Nested calls become savepoints, so callers can compose this primitive in a larger write.
      this.enqueueNotificationForWorkItemFact(item, input, seq);
      return { seq, duplicate: false };
    });
  }

  /** Work-item events in stable seq order, optionally scoped to one item or actor. */
  listWorkItemEvents(input: { itemId?: string; actor?: string; kind?: string; afterSeq?: number; limit?: number } = {}): Array<{
    seq: number; itemId: string; revision: number; actor: string | null; kind: string;
    occurredAt: string; sourceKind: string; sourceId: string; payload: Record<string, unknown> | null;
  }> {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (input.itemId) { clauses.push("item_id=?"); args.push(input.itemId); }
    if (input.actor) { clauses.push("actor=?"); args.push(input.actor); }
    if (input.kind) { clauses.push("kind=?"); args.push(input.kind); }
    if (input.afterSeq !== undefined) { clauses.push("seq>? "); args.push(input.afterSeq); }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const rows = this.db.prepare(`SELECT * FROM work_item_events${where} ORDER BY seq LIMIT ${limit}`).all(...args) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      seq: Number(row.seq), itemId: String(row.item_id), revision: Number(row.revision),
      actor: (row.actor as string | null) ?? null, kind: String(row.kind),
      occurredAt: String(row.occurred_at), sourceKind: String(row.source_kind), sourceId: String(row.source_id),
      payload: row.payload_json ? (JSON.parse(String(row.payload_json)) as Record<string, unknown>) : null,
    }));
  }

  /**
   * P0-022: the actor's read cursor for one scope ("global" or "project:<id>").
   * Only an explicit "seen" raises it; GET paths never touch it.
   */
  getWorkItemReadCursor(actor: string, scopeKey: string): number {
    const row = this.db.prepare("SELECT last_seen_seq FROM work_item_reads WHERE actor=? AND scope_key=?")
      .get(actor, scopeKey) as unknown as { last_seen_seq: number } | undefined;
    return row ? Number(row.last_seen_seq) : 0;
  }

  /**
   * P0-022: raise the actor's cursor for one scope, at most to `maxAllowedSeq` (the snapshot's
   * displayed upper bound) and never downwards. Returns the stored value after the call.
   * An out-of-order or over-bound request leaves the cursor unchanged.
   */
  advanceWorkItemReadCursor(actor: string, scopeKey: string, seenSeq: number, maxAllowedSeq: number): number {
    if (!actor.trim()) throw new Error("Read cursor requires an actor.");
    if (!scopeKey.trim()) throw new Error("Read cursor requires a scope key.");
    if (!Number.isInteger(seenSeq) || seenSeq < 0) throw new Error("Read cursor seenSeq must be a non-negative integer.");
    if (!Number.isInteger(maxAllowedSeq) || maxAllowedSeq < 0) throw new Error("Read cursor upper bound must be a non-negative integer.");
    return this.transaction(() => {
      const target = Math.min(seenSeq, maxAllowedSeq);
      this.db.prepare(`INSERT INTO work_item_reads(actor, scope_key, last_seen_seq) VALUES (?, ?, ?)
        ON CONFLICT(actor, scope_key) DO UPDATE SET last_seen_seq=MAX(last_seen_seq, excluded.last_seen_seq)`)
        .run(actor, scopeKey, target);
      return this.getWorkItemReadCursor(actor, scopeKey);
    });
  }

  /**
   * P0-021: record one authoritative delivery fact (valid delivery or invalidation) for the
   * work item behind a Ticket, with safe references only (finalHead/finalTree). The stable
   * source id makes a replay idempotent; queries read this instead of re-running checks.
   */
  recordDeliveryFact(input: {
    ticketId: string; kind: "delivered" | "delivery_invalidated";
    finalHead: string | null; finalTree: string | null; sourceId: string; occurredAt?: string;
  }): boolean {
    const mapping = this.db.prepare(
      "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
    ).get(input.ticketId) as unknown as { item_id: string; revision: number } | undefined;
    if (!mapping) return false;
    this.appendWorkItemEvent({
      itemId: String(mapping.item_id), revision: Number(mapping.revision), kind: input.kind,
      actor: "system", sourceKind: "delivery", sourceId: input.sourceId,
      ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
      payload: { ticketId: input.ticketId, finalHead: input.finalHead, finalTree: input.finalTree },
    });
    return true;
  }

  /**
   * P0-020: record one explicit participation by a real actor on the work item behind a Ticket.
   * Only genuine decisions count: the caller must have already persisted the underlying approval,
   * answer or input in the same transaction. Unmapped Tickets have no item and record nothing.
   * The stable source id makes a replay idempotent.
   */
  recordParticipation(input: { ticketId: string; actor: string; kind: string; sourceId: string; payload?: Record<string, unknown> | null }): boolean {
    const mapping = this.db.prepare(
      "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
    ).get(input.ticketId) as unknown as { item_id: string; revision: number } | undefined;
    if (!mapping) return false;
    this.appendWorkItemEvent({
      itemId: String(mapping.item_id), revision: Number(mapping.revision), kind: input.kind,
      actor: input.actor, sourceKind: "decision", sourceId: input.sourceId, payload: input.payload ?? null,
    });
    return true;
  }

  /**
   * P0-015: idempotently bind a dispatched plan-step Ticket to its work item revision and step.
   * The plan, the step and the project are re-validated from the database. A replay of the same
   * event finds the existing mapping and does nothing; a forged or mismatched context throws.
   */
  bindPlanStepTicket(input: { ticketId: string; planId: string; stepId: string; projectId: string }): void {
    const plan = this.db.prepare("SELECT id, project_id FROM assistant_plans WHERE id=?").get(input.planId) as unknown as { id: string; project_id: string } | undefined;
    if (!plan) throw new Error(`Assistant plan not found: ${input.planId}`);
    if (plan.project_id !== input.projectId) throw new Error(`Plan ${input.planId} belongs to project ${plan.project_id}, not ${input.projectId}.`);
    const step = this.db.prepare("SELECT id, plan_id, status FROM assistant_plan_steps WHERE id=?").get(input.stepId) as unknown as { id: string; plan_id: string; status: string } | undefined;
    if (!step || step.plan_id !== input.planId) throw new Error(`Plan step not found in plan: ${input.stepId}`);
    const revision = this.db.prepare("SELECT item_id, revision FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1").get(input.planId) as unknown as { item_id: string; revision: number } | undefined;
    if (!revision) return; // legacy plan without a registered item: P0-024 isolates it, no guessing here.
    const existing = this.db.prepare("SELECT ticket_id FROM work_item_tickets WHERE ticket_id=?").get(input.ticketId) as unknown as { ticket_id: string } | undefined;
    if (existing) return; // replay: the mapping already exists.
    const attempt = Number((this.db.prepare(
      "SELECT COUNT(*) AS c FROM work_item_tickets WHERE item_id=? AND revision=? AND step_id=?",
    ).get(revision.item_id, revision.revision, input.stepId) as { c: number }).c) + 1;
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO work_item_tickets(ticket_id, item_id, revision, step_id, role, attempt, created_at)
      VALUES (?, ?, ?, ?, 'step', ?, ?)`).run(input.ticketId, revision.item_id, revision.revision, input.stepId, attempt, now);
    // P0-017/018: the binding fact goes through the unified event primitive; the source id names
    // the exact step attempt, so a replay never duplicates it.
    this.appendWorkItemEvent({
      itemId: revision.item_id, revision: revision.revision, kind: "ticket_bound",
      actor: "system", sourceKind: "plan_step", sourceId: `plan:${input.planId}:step:${input.stepId}:attempt:${attempt}`,
      payload: { ticketId: input.ticketId, stepId: input.stepId, attempt, planId: input.planId },
    });
  }

  /**
   * P2-011: bind a review-feedback rework Ticket to the exact parent item/revision and step
   * family. The parent mapping is the source of truth; callers cannot place a rework Ticket
   * under another item. The new attempt is visible to overall acceptance and is never treated
   * as an automatic DELIVERED result for the parent.
   */
  bindReworkTicket(input: {
    parentTicketId: string;
    reworkTicketId: string;
    itemId: string;
    revision: number;
  }): {
    ticketId: string; itemId: string; revision: number; stepId: string | null;
    role: "standalone" | "step"; attempt: number; duplicate: boolean;
  } {
    return this.transaction(() => {
      if (input.parentTicketId === input.reworkTicketId) throw new Error("A rework Ticket cannot link to itself.");
      const parent = this.db.prepare(
        "SELECT item_id, revision, step_id, role FROM work_item_tickets WHERE ticket_id=?",
      ).get(input.parentTicketId) as {
        item_id: string; revision: number; step_id: string | null; role: "standalone" | "step";
      } | undefined;
      if (!parent || String(parent.item_id) !== input.itemId || Number(parent.revision) !== input.revision) {
        throw new Error("Parent Ticket is not mapped to the requested work item revision.");
      }
      const task = this.getTask(input.reworkTicketId);
      const item = this.getWorkItem(input.itemId);
      if (!item || task.projectId !== item.projectId) throw new Error("Rework Ticket belongs to another project.");
      const existing = this.db.prepare(
        "SELECT item_id, revision, step_id, role, attempt FROM work_item_tickets WHERE ticket_id=?",
      ).get(input.reworkTicketId) as {
        item_id: string; revision: number; step_id: string | null; role: "standalone" | "step"; attempt: number;
      } | undefined;
      if (existing) {
        if (String(existing.item_id) !== input.itemId || Number(existing.revision) !== input.revision) {
          throw new Error("Rework Ticket is already mapped to a different work item revision.");
        }
        return {
          ticketId: input.reworkTicketId, itemId: input.itemId, revision: input.revision,
          stepId: existing.step_id, role: existing.role, attempt: Number(existing.attempt), duplicate: true,
        };
      }
      const stepId = parent.step_id === null ? null : String(parent.step_id);
      const role = parent.role;
      const attempt = Number((this.db.prepare(
        `SELECT COUNT(*) AS c FROM work_item_tickets
         WHERE item_id=? AND revision=? AND role=? AND ${stepId === null ? "step_id IS NULL" : "step_id=?"}`,
      ).get(...(stepId === null ? [input.itemId, input.revision, role] : [input.itemId, input.revision, role, stepId])) as { c: number }).c) + 1;
      this.db.prepare(
        `INSERT INTO work_item_tickets(ticket_id, item_id, revision, step_id, role, attempt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.reworkTicketId, input.itemId, input.revision, stepId, role, attempt, new Date().toISOString());
      return {
        ticketId: input.reworkTicketId, itemId: input.itemId, revision: input.revision,
        stepId, role, attempt, duplicate: false,
      };
    });
  }
  getSourceEvent(ticketId: string): SourceEvent {
    const row = this.db.prepare(`SELECT e.event_json FROM source_events e
      JOIN tasks t ON t.source_event_id=e.id WHERE t.id=?`).get(ticketId) as { event_json: string } | undefined;
    if (!row) throw new Error(`Source event not found for ${ticketId}`);
    return JSON.parse(row.event_json) as SourceEvent;
  }
  getSourceEventById(eventId: string): SourceEvent {
    const row = this.db.prepare("SELECT event_json FROM source_events WHERE id=?").get(eventId) as { event_json: string } | undefined;
    if (!row) throw new Error(`Source event not found: ${eventId}`);
    return JSON.parse(row.event_json) as SourceEvent;
  }

  routeSourceEvent(input: {
    event: SourceInboxEvent;
    projectId: string;
    requestText: string;
    action: "CREATE_TICKET" | "CREATE_FOLLOW_UP";
    programDecision: SourceProgramFilterAudit;
    semanticDecision: SourceSemanticFilterAudit;
    threadId?: string;
    parentTicketId?: string;
    proposal?: TaskProposal;
    /** A local, already-confirmed review action may be recorded while external polling stays off. */
    trustedLocalFeedback?: boolean;
  }): { ticket: TicketDetail; action: SourceActionRecord; created: boolean } {
    const requestText = input.requestText.trim();
    if (requestText.length < 1 || requestText.length > 12000) {
      throw new Error("Routed source request text must be 1-12000 characters.");
    }
    return this.transaction(() => {
      const previous = this.findSourceActionByEvent(input.event.id);
      if (previous) {
        if (previous.action !== input.action || !previous.targetTicketId) {
          throw new Error("Source event already has a different durable routing action.");
        }
        return { ticket: this.getTask(previous.targetTicketId), action: previous, created: false };
      }
      const queued = this.db.prepare("SELECT COUNT(*) AS count FROM triggers WHERE state IN ('QUEUED','PROCESSING')").get() as { count: number };
      if (Number(queued.count) >= this.getSystemBudgetSettings().backpressureLimit) {
        throw new Error("ROUTER_QUEUE_FULL");
      }

      const parent = input.parentTicketId ? this.getTask(input.parentTicketId) : null;
      const parentReport = parent ? this.getReviewReport(parent.id) : null;
      let thread: Thread | null = null;
      let chainHops = 0;
      if (input.action === "CREATE_FOLLOW_UP") {
        if (!parent || !input.threadId || !input.proposal) {
          throw new Error("A Follow-up Ticket requires a parent Ticket, Thread, and inherited proposal.");
        }
        if (!parent.mandate || !parent.contract || !parentReport || parentReport.overall !== "PASS") {
          throw new Error("A Follow-up Ticket requires an active parent Mandate and passing candidate evidence.");
        }
        // Cross-Ticket depth fuse. agent_nodes.depth <= 2 bounds the tree inside one Ticket and says nothing
        // about Tickets spawning Tickets, which until now was unbounded: a source that kept disagreeing with a
        // human could grow the ledger forever. The count is read from the stored row rather than re-walked, so
        // a broken link row cannot reset a chain to zero.
        chainHops = parent.chainHops + 1;
        if (chainHops > CHAIN_HOP_LIMIT) {
          throw new Error(`CHAIN_HOP_LIMIT: ${CHAIN_HOP_LIMIT} follow-up generations reached; human reset required.`);
        }
        thread = this.getThread(input.threadId);
        if (
          thread.sourceKind !== input.event.sourceKind ||
          thread.sourceInstanceId !== input.event.sourceInstanceId ||
          thread.externalKey !== input.event.externalThreadKey ||
          thread.projectId !== input.projectId
        ) {
          throw new Error("Follow-up Source event does not match the registered Thread.");
        }
      } else if (parent || input.threadId) {
        throw new Error("A new source Ticket cannot declare a parent or reuse an existing Thread.");
      } else if (this.findThreadByExternalKey(
        input.event.sourceKind,
        input.event.sourceInstanceId,
        input.event.externalThreadKey,
      )) {
        throw new Error("A new source Ticket requires an unused external Thread key.");
      }

      const ticketId = `T-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
      const now = new Date().toISOString();
      const sourceEvent: SourceEvent = {
        id: input.event.id,
        sourceKind: input.event.sourceKind,
        sourceInstanceId: input.event.sourceInstanceId,
        receivedAt: input.event.receivedAt,
        actor: input.event.actor,
        requestText,
        ...(input.event.repositoryHint ? { repositoryHint: input.event.repositoryHint } : {}),
        metadata: {
          ...input.event.metadata,
          projectId: input.projectId,
          untrustedSourceText: true,
          externalThreadKey: input.event.externalThreadKey,
          ...(parent ? {
            followUp: true,
            parentTicketId: parent.id,
            parentMandateId: parent.mandate!.mandateId,
            parentFinalHead: parentReport!.finalHead,
            parentFinalTree: parentReport!.finalTree,
          } : {}),
        },
        externalEventId: input.event.externalEventId,
        dedupKey: input.event.dedupKey,
        eventType: input.event.eventType,
        sourceMode: "auto",
      };
      this.db.prepare("INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES (?, ?, ?, ?, ?)")
        .run(sourceEvent.id, input.projectId, JSON.stringify(sourceEvent), sourceEvent.receivedAt, ticketId);
      this.db.prepare(`INSERT INTO tasks(id, source_event_id, project_id, request_text, state, chain_hops, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'DRAFT', ?, ?, ?)`)
        .run(ticketId, sourceEvent.id, input.projectId, requestText, chainHops, now, now);

      const threadId = thread?.id ?? `TH-${sourceEvent.id}`;
      if (!thread) {
        this.db.prepare(`INSERT INTO threads(id, source_kind, source_instance_id, external_key,
          project_id, ticket_id, title, state, metadata_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', '{}', ?, ?)`)
          .run(
            threadId,
            input.event.sourceKind,
            input.event.sourceInstanceId,
            input.event.externalThreadKey,
            input.projectId,
            ticketId,
            input.event.title.slice(0, 200),
            now,
            now,
          );
      }
      this.db.prepare(`INSERT OR IGNORE INTO subscriptions(id, thread_id, ticket_id, active, created_at)
        VALUES (?, ?, ?, 1, ?)`)
        .run(`SUB-${sourceEvent.id}`, threadId, ticketId, now);
      const triggerId = `TR-${sourceEvent.id}`;
      const triggerState = input.proposal ? "ROUTED" : "QUEUED";
      this.db.prepare(`INSERT INTO triggers(id, thread_id, source_event_id, ticket_id, dedup_key,
        priority, state, attempts, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 100, ?, 0, ?, ?)`)
        .run(triggerId, threadId, sourceEvent.id, ticketId, `trigger:${input.event.dedupKey}`, triggerState, now, now);
      this.db.prepare(`INSERT INTO inputs(id, ticket_id, thread_id, trigger_id, dedup_key, body,
        priority, state, delivery_attempt, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 100, 'ASSIGNED', 0, ?, ?)`)
        .run(`IN-${sourceEvent.id}`, ticketId, threadId, triggerId, `input:${input.event.dedupKey}`, requestText, now, now);

      if (input.proposal) {
        this.saveProposal(ticketId, input.proposal);
        this.applyWorkerInputStates(ticketId, [{ id: `IN-${sourceEvent.id}`, state: "ACTED" }]);
      }
      if (parent) {
        this.createFollowUpLink({
          id: `FL-${sourceEvent.id}`,
          parentTicketId: parent.id,
          followUpTicketId: ticketId,
          parentMandateId: parent.mandate!.mandateId,
          parentFinalHead: parentReport!.finalHead,
          parentFinalTree: parentReport!.finalTree,
          sourceKind: input.event.sourceKind,
          sourceInstanceId: input.event.sourceInstanceId,
          externalThreadKey: input.event.externalThreadKey,
          externalEventId: input.event.externalEventId,
        });
      }
      const action = this.recordSourceAction({
        id: `SA-${sourceEvent.id}`,
        sourceEventId: input.event.id,
        action: input.action,
        rationale: input.semanticDecision.rationale,
        programDecision: input.programDecision,
        semanticDecision: input.semanticDecision,
        targetProjectId: input.projectId,
        targetThreadId: threadId,
        targetTicketId: ticketId,
        ...(input.trustedLocalFeedback
          && input.event.sourceKind === "local_panel"
          && input.event.sourceInstanceId === "assistant-review"
          ? { internalLocalAction: true } : {}),
      });
      this.appendEvent(ticketId, {
        type: parent ? "follow_up_created" : "source_received",
        message: parent
          ? "Follow-up Ticket persisted with parent Mandate and candidate references; human approval is still required."
          : "External Source event persisted as a draft Ticket; no external action was sent.",
        data: {
          sourceEventId: input.event.id,
          ...(parent ? {
            parentTicketId: parent.id,
            parentMandateId: parent.mandate!.mandateId,
            parentFinalHead: parentReport!.finalHead,
            parentFinalTree: parentReport!.finalTree,
          } : {}),
        },
      });
      return { ticket: this.getTask(ticketId), action, created: true };
    });
  }

  registerSourceRuntime(input: {
    sourceKind: SourceKind;
    sourceInstanceId: string;
    mode?: SourceMode;
    enabled?: boolean;
    filter?: Record<string, unknown>;
  }): SourceRuntimeSettings {
    if (!SOURCE_KINDS.includes(input.sourceKind)) throw new Error(`Unsupported source kind: ${input.sourceKind}`);
    if (!input.sourceInstanceId.trim() || input.sourceInstanceId.length > 200) {
      throw new Error("Source instance ID must be 1-200 characters.");
    }
    const mode = input.mode ?? "off";
    if (!SOURCE_MODES.includes(mode)) throw new Error(`Unsupported source mode: ${mode}`);
    if (mode === "auto") {
      throw new Error("A source cannot be registered directly in auto mode. Use off -> observe -> auto.");
    }
    const now = new Date().toISOString();
    const enabled = (input.enabled ?? mode !== "off") ? 1 : 0;
    // Absent argument is not the same as an empty filter. Only an explicit filter rewrites the column, so a
    // caller that re-registers to change one thing cannot silently erase the project binding.
    const existing = this.db.prepare(`SELECT source_kind, filter_json FROM source_runtime_settings
      WHERE source_kind=? AND source_instance_id=?`).get(input.sourceKind, input.sourceInstanceId) as
      | { filter_json: string } | undefined;
    const filterJson = JSON.stringify(input.filter ?? (existing ? JSON.parse(existing.filter_json) : {}));
    // Registered before? Then this call has to actually change the row. `INSERT OR IGNORE` used to answer the
    // route with 201 Created while writing nothing at all - not even updated_at - which left the acceptance
    // plane permanently unable to bind a project to a source it had registered too early, and source-auto
    // therefore ignoring every thread forever (CARD-SOURCE-REGISTER-IGNORES-FILTER).
    //
    // Mode is deliberately not written here. A source reaches auto only through the audited
    // off -> observe -> auto transition on the mode route, and letting a registration call set it would be a
    // second, ungoverned door into auto.

    if (existing) {
      // An update touches only what the caller named. The first version of this branch also wrote `enabled`
      // from a default, which silently switched a working auto source off: the route answered 200 with the
      // filter correctly stored, and processPending then refused every evaluation because the source read as
      // disabled. Live verification caught it on the plane within minutes.
      if (input.enabled === undefined) {
        this.db.prepare(`UPDATE source_runtime_settings
          SET filter_json=?, updated_at=? WHERE source_kind=? AND source_instance_id=?`)
          .run(filterJson, now, input.sourceKind, input.sourceInstanceId);
      } else {
        this.db.prepare(`UPDATE source_runtime_settings
          SET enabled=?, filter_json=?, updated_at=? WHERE source_kind=? AND source_instance_id=?`)
          .run(enabled, filterJson, now, input.sourceKind, input.sourceInstanceId);
      }
    } else {
      this.db.prepare(`INSERT INTO source_runtime_settings(
        source_kind, source_instance_id, enabled, mode, filter_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)`).run(input.sourceKind, input.sourceInstanceId, enabled, mode, filterJson, now);
    }
    return this.getSourceRuntime(input.sourceKind, input.sourceInstanceId);
  }

  /**
   * Release the machine's own "ignore" claim on events that were rejected only because the source had no
   * project binding yet, so a later binding can be honoured without waiting for a new external event
   * (operator ruling A on CARD-SOURCE-AUTO-NO-REEVALUATE-ACTED).
   *
   * Deliberately narrow:
   *   - only rows whose stored program decision carries ruleId `registered_project.required`; a review or CI
   *     event ignored for having no parent thread keeps its decision, because binding a project does not make
   *     that reasoning wrong;
   *   - only rows that created nothing (`target_ticket_id IS NULL`), so a ticket that exists is never reopened
   *     and nothing a human has handled can come back;
   *   - the immutable observation rows are untouched, so the audit trail still shows what was decided, when,
   *     and on what grounds. Only the auto-mode claim is released.
   * Bounded by `limit`, and idempotent: after a re-evaluation the replacement action row no longer matches, so a
   * second call returns 0.
   */
  releaseFilterIgnoredSourceActions(
    sourceKind: SourceKind,
    sourceInstanceId: string,
    limit = 200,
  ): number {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("limit must be 1-500.");
    const rows = this.db.prepare(`SELECT id FROM source_actions
      WHERE source_kind=? AND source_instance_id=? AND action='IGNORE' AND target_ticket_id IS NULL
        AND json_extract(program_decision_json,'$.ruleId')='registered_project.required'
      LIMIT ?`).all(sourceKind, sourceInstanceId, limit) as Array<{ id: string }>;
    if (rows.length === 0) return 0;
    const remove = this.db.prepare(`DELETE FROM source_actions WHERE id=?`);
    this.transaction(() => { for (const row of rows) remove.run(row.id); });
    return rows.length;
  }

  getSourceRuntime(sourceKind: SourceKind, sourceInstanceId: string): SourceRuntimeSettings {
    const row = this.db.prepare(`SELECT * FROM source_runtime_settings
      WHERE source_kind=? AND source_instance_id=?`).get(sourceKind, sourceInstanceId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Source runtime not found: ${sourceKind}/${sourceInstanceId}`);
    return {
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      enabled: Number(row.enabled) === 1,
      mode: String(row.mode) as SourceMode,
      filter: JSON.parse(String(row.filter_json)) as Record<string, unknown>,
      updatedAt: String(row.updated_at),
    };
  }

  listSourceRuntimes(): SourceRuntimeSettings[] {
    const rows = this.db.prepare(`SELECT * FROM source_runtime_settings
      ORDER BY source_kind, source_instance_id`).all() as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      enabled: Number(row.enabled) === 1,
      mode: String(row.mode) as SourceMode,
      filter: JSON.parse(String(row.filter_json)) as Record<string, unknown>,
      updatedAt: String(row.updated_at),
    }));
  }

  setSourceMode(sourceKind: SourceKind, sourceInstanceId: string, mode: SourceMode): SourceRuntimeSettings {
    if (!SOURCE_MODES.includes(mode)) throw new Error(`Unsupported source mode: ${mode}`);
    return this.transaction(() => {
      const current = this.getSourceRuntime(sourceKind, sourceInstanceId);
      const ranks: Record<SourceMode, number> = { off: 0, observe: 1, auto: 2 };
      if (ranks[mode] > ranks[current.mode] + 1) {
        throw new Error(`Source mode transition ${current.mode} -> ${mode} is not allowed.`);
      }
      if (mode === "auto") {
        const gate = this.checkSourceAutoRelease(sourceKind, sourceInstanceId, SOURCE_AUTO_REQUIRED_GATES);
        if (!gate.allowed) {
          throw new Error(`Source auto release approval is incomplete: ${gate.reasons.join(" ")}`);
        }
      }
      const enabled = mode === "off" ? 0 : 1;
      this.db.prepare(`UPDATE source_runtime_settings
        SET mode=?, enabled=?, updated_at=?
        WHERE source_kind=? AND source_instance_id=?`)
        .run(mode, enabled, new Date().toISOString(), sourceKind, sourceInstanceId);
      return this.getSourceRuntime(sourceKind, sourceInstanceId);
    });
  }

  recordReleaseApproval(input: {
    id: string;
    scope: string;
    requiredGateIds: readonly string[];
    evidence: ReleaseApprovalEvidence[];
    approver: string;
    expiresAt?: string | null;
    approvedAt?: string;
    evidenceRoot?: string;
    verifyFiles?: boolean;
  }): ReleaseApproval {
    if (!input.id.trim() || input.id.length > 200) throw new Error("Release approval ID must be 1-200 characters.");
    if (!input.scope.trim() || input.scope.length > 300) throw new Error("Release approval scope must be 1-300 characters.");
    if (!input.approver.trim() || input.approver.length > 200) throw new Error("Release approver must be 1-200 characters.");
    assertHumanApprovalPrincipal(input.approver, "release approval");
    const requiredGateIds = [...new Set(input.requiredGateIds.map((gateId) => gateId.trim()))].filter(Boolean);
    if (requiredGateIds.length === 0) throw new Error("Release approval requires at least one gate ID.");
    if (requiredGateIds.length > 64) throw new Error("Release approval requires at most 64 gate IDs.");
    if (requiredGateIds.some((gateId) => !/^S[0-9]{2}$/.test(gateId))) {
      throw new Error("Release approval gate IDs must use the S## form.");
    }
    const evidenceById = new Map<string, ReleaseApprovalEvidence>();
    for (const item of input.evidence) {
      const gateId = item.gateId.trim();
      const evidencePath = item.evidencePath.trim();
      const digest = item.sha256.toLowerCase();
      if (!/^S[0-9]{2}$/.test(gateId)) throw new Error(`Release evidence gate ID is invalid: ${gateId}`);
      if (!evidencePath || evidencePath.length > 1000) throw new Error("Release evidence path must be 1-1000 characters.");
      if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`Release evidence SHA-256 is invalid for ${gateId}.`);
      evidenceById.set(gateId, { gateId, evidencePath, sha256: digest });
    }
    if (new Set(input.evidence.map((item) => item.gateId)).size !== input.evidence.length) {
      throw new Error("Release approval evidence must contain each gate ID once.");
    }
    for (const gateId of requiredGateIds) {
      if (!evidenceById.has(gateId)) throw new Error(`Release approval is missing evidence for ${gateId}.`);
    }
    const evidence = requiredGateIds.map((gateId) => evidenceById.get(gateId)!);
    for (const item of evidence) {
      const absolute = input.evidenceRoot
        ? (isAbsolute(item.evidencePath) ? item.evidencePath : resolve(input.evidenceRoot, item.evidencePath))
        : item.evidencePath;
      if (input.verifyFiles !== false) {
        if (!existsSync(absolute)) throw new Error(`Release evidence file is missing: ${item.evidencePath}`);
        const actual = createHash("sha256").update(readFileSync(absolute)).digest("hex");
        if (actual !== item.sha256) throw new Error(`Release evidence digest mismatch for ${item.gateId}.`);
      }
    }
    const approvedAt = input.approvedAt ?? new Date().toISOString();
    const approvalDigest = sha256(canonicalJson({
      id: input.id,
      scope: input.scope,
      requiredGateIds,
      evidence,
      approver: input.approver,
      approvedAt,
      expiresAt: input.expiresAt ?? null,
    }));
    return this.transaction(() => {
      const existing = this.getReleaseApproval(input.id);
      if (existing) {
        if (existing.approvalDigest !== approvalDigest) throw new Error("Release approval ID already exists with different content.");
        return existing;
      }
      this.db.prepare(`INSERT INTO release_approvals(
        id, scope, required_gate_ids_json, evidence_json, approver, approved_at,
        expires_at, revoked_by, revoked_at, revoke_reason, approval_digest
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`).run(
        input.id,
        input.scope,
        JSON.stringify(requiredGateIds),
        JSON.stringify(evidence),
        input.approver,
        approvedAt,
        input.expiresAt ?? null,
        approvalDigest,
      );
      return this.getReleaseApproval(input.id)!;
    });
  }

  getReleaseApproval(id: string): ReleaseApproval | null {
    const row = this.db.prepare("SELECT * FROM release_approvals WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row ? this.releaseApprovalFromRow(row) : null;
  }

  getActiveReleaseApproval(scope: string, now = new Date()): ReleaseApproval | null {
    const rows = this.db.prepare(`SELECT * FROM release_approvals
      WHERE scope=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY approved_at DESC, id DESC`).all(scope, now.toISOString()) as unknown as Array<Record<string, unknown>>;
    const row = rows[0];
    return row ? this.releaseApprovalFromRow(row) : null;
  }

  listReleaseApprovals(scope?: string, includeRevoked = false): ReleaseApproval[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (scope) { clauses.push("scope=?"); values.push(scope); }
    if (!includeRevoked) clauses.push("revoked_at IS NULL");
    const rows = this.db.prepare(`SELECT * FROM release_approvals
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY approved_at DESC, id DESC`).all(...values) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.releaseApprovalFromRow(row));
  }

  revokeReleaseApproval(input: { id: string; actor: string; reason: string; revokedAt?: string }): ReleaseApproval {
    return this.transaction(() => {
      const approval = this.getReleaseApproval(input.id);
      if (!approval) throw new Error(`Release approval not found: ${input.id}`);
      if (approval.revokedAt) return approval;
      this.db.prepare(`UPDATE release_approvals SET revoked_by=?, revoked_at=?, revoke_reason=?
        WHERE id=? AND revoked_at IS NULL`)
        .run(input.actor, input.revokedAt ?? new Date().toISOString(), input.reason.slice(0, 4000), input.id);
      return this.getReleaseApproval(input.id)!;
    });
  }

  checkSourceAutoRelease(
    sourceKind: SourceKind,
    sourceInstanceId: string,
    requiredGateIds: readonly string[],
    now = new Date(),
  ): ReleaseApprovalCheck {
    const scope = `source-auto:${sourceKind}:${sourceInstanceId}`;
    const reasons: string[] = [];
    if (!this.getFeatureFlags().externalSources) reasons.push("externalSources Feature Flag is disabled.");
    const approval = this.getActiveReleaseApproval(scope, now);
    if (!approval) reasons.push(`No unrevoked source-auto approval exists for ${scope}.`);
    const missingGateIds = approval
      ? requiredGateIds.filter((gateId) => !approval.requiredGateIds.includes(gateId))
      : [...requiredGateIds];
    if (missingGateIds.length) reasons.push(`Approval is missing gates: ${missingGateIds.join(", ")}.`);
    return {
      allowed: reasons.length === 0,
      approval,
      missingGateIds,
      reasons,
      checkedAt: now.toISOString(),
    };
  }

  private releaseApprovalFromRow(row: Record<string, unknown>): ReleaseApproval {
    return {
      id: String(row.id),
      scope: String(row.scope),
      requiredGateIds: JSON.parse(String(row.required_gate_ids_json)) as string[],
      evidence: JSON.parse(String(row.evidence_json)) as ReleaseApprovalEvidence[],
      approver: String(row.approver),
      approvedAt: String(row.approved_at),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      revokedBy: row.revoked_by ? String(row.revoked_by) : null,
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      revokeReason: row.revoke_reason ? String(row.revoke_reason) : null,
      approvalDigest: String(row.approval_digest),
    };
  }

  ingestSourceInboxEvent(event: SourceInboxEvent): {
    event: SourceInboxEvent;
    duplicate: boolean;
    runtime: SourceRuntimeSettings;
  } {
    if (!SOURCE_KINDS.includes(event.sourceKind)) throw new Error(`Unsupported source kind: ${event.sourceKind}`);
    if (!event.id || event.id.length > 200) throw new Error("Source inbox event ID must be 1-200 characters.");
    if (!event.dedupKey || event.dedupKey.length > 500) throw new Error("Source dedup key must be 1-500 characters.");
    if (!/^[a-f0-9]{64}$/.test(event.payloadDigest)) throw new Error("Source payload digest must be SHA-256 hex.");
    return this.transaction(() => {
      let runtimeRow = this.db.prepare(`SELECT * FROM source_runtime_settings
        WHERE source_kind=? AND source_instance_id=?`).get(event.sourceKind, event.sourceInstanceId) as Record<string, unknown> | undefined;
      if (!runtimeRow) {
        this.registerSourceRuntime({
          sourceKind: event.sourceKind,
          sourceInstanceId: event.sourceInstanceId,
          mode: "off",
          enabled: false,
        });
        runtimeRow = this.db.prepare(`SELECT * FROM source_runtime_settings
          WHERE source_kind=? AND source_instance_id=?`).get(event.sourceKind, event.sourceInstanceId) as Record<string, unknown>;
      }
      const existing = this.db.prepare(`SELECT * FROM source_inbox_events
        WHERE source_kind=? AND source_instance_id=? AND dedup_key=?`)
        .get(event.sourceKind, event.sourceInstanceId, event.dedupKey) as Record<string, unknown> | undefined;
      if (existing) {
        const stored = this.sourceInboxFromRow(existing);
        if (stored.payloadDigest !== event.payloadDigest) {
          throw new Error(`SOURCE_DEDUP_CONFLICT: ${event.dedupKey} was already stored with a different payload.`);
        }
        return {
          event: stored,
          duplicate: true,
          runtime: this.getSourceRuntime(event.sourceKind, event.sourceInstanceId),
        };
      }
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO source_inbox_events(
        id, source_kind, source_instance_id, external_event_id, external_thread_key,
        event_type, dedup_key, received_at, actor_id, actor_display_name,
        title, body, repository_hint, metadata_json, payload_digest, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        event.id,
        event.sourceKind,
        event.sourceInstanceId,
        event.externalEventId,
        event.externalThreadKey,
        event.eventType,
        event.dedupKey,
        event.receivedAt,
        event.actor.id,
        event.actor.displayName,
        event.title,
        event.body,
        event.repositoryHint ?? null,
        JSON.stringify(event.metadata),
        event.payloadDigest,
        now,
      );
      return {
        event,
        duplicate: false,
        runtime: this.getSourceRuntime(event.sourceKind, event.sourceInstanceId),
      };
    });
  }

  getSourceInboxEvent(id: string): SourceInboxEvent {
    const row = this.db.prepare("SELECT * FROM source_inbox_events WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Source inbox event not found: ${id}`);
    return this.sourceInboxFromRow(row);
  }

  listSourceInboxEvents(input: {
    sourceKind?: SourceKind;
    sourceInstanceId?: string;
    limit?: number;
  } = {}): SourceInboxEvent[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (input.sourceKind) {
      clauses.push("source_kind=?");
      values.push(input.sourceKind);
    }
    if (input.sourceInstanceId) {
      clauses.push("source_instance_id=?");
      values.push(input.sourceInstanceId);
    }
    values.push(input.limit ?? 200);
    const rows = this.db.prepare(`SELECT * FROM source_inbox_events
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY received_at DESC, id DESC LIMIT ?`).all(...values) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.sourceInboxFromRow(row));
  }

  listPendingSourceEvents(
    sourceKind: SourceKind,
    sourceInstanceId: string,
    limit = 200,
  ): SourceInboxEvent[] {
    const runtime = this.db.prepare(`SELECT mode FROM source_runtime_settings
      WHERE source_kind=? AND source_instance_id=?`).get(sourceKind, sourceInstanceId) as { mode: string } | undefined;
    if (!runtime || runtime.mode === "off") return [];
    // In observe mode an event is evaluated once into immutable observation data.
    // In auto mode, prior observation is advisory only: auto claims an event once
    // through source_actions, so an observe event can later be acted on exactly once.
    const exclusion = runtime.mode === "auto"
      ? "AND a.id IS NULL"
      : "AND o.id IS NULL AND a.id IS NULL";
    const rows = this.db.prepare(`SELECT e.* FROM source_inbox_events e
      LEFT JOIN source_observations o ON o.source_event_id=e.id
      LEFT JOIN source_actions a ON a.source_event_id=e.id
      WHERE e.source_kind=? AND e.source_instance_id=? ${exclusion}
      ORDER BY e.received_at, e.id LIMIT ?`)
      .all(sourceKind, sourceInstanceId, limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.sourceInboxFromRow(row));
  }

  private sourceInboxFromRow(row: Record<string, unknown>): SourceInboxEvent {
    return {
      id: String(row.id),
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      externalEventId: String(row.external_event_id),
      externalThreadKey: String(row.external_thread_key),
      eventType: String(row.event_type),
      dedupKey: String(row.dedup_key),
      receivedAt: String(row.received_at),
      actor: {
        id: String(row.actor_id),
        displayName: String(row.actor_display_name),
      },
      title: String(row.title),
      body: String(row.body),
      ...(row.repository_hint ? { repositoryHint: String(row.repository_hint) } : {}),
      metadata: JSON.parse(String(row.metadata_json)) as Record<string, unknown>,
      payloadDigest: String(row.payload_digest),
    };
  }

  recordSourceAction(input: {
    id: string;
    sourceEventId: string;
    action: SourceActionRecord["action"];
    rationale: string;
    programDecision: SourceProgramFilterAudit;
    semanticDecision?: SourceSemanticFilterAudit | null;
    targetProjectId?: string | null;
    targetThreadId?: string | null;
    targetTicketId?: string | null;
    internalLocalAction?: boolean;
  }): SourceActionRecord {
    return this.transaction(() => {
      const event = this.getSourceInboxEvent(input.sourceEventId);
      const runtime = this.getSourceRuntime(event.sourceKind, event.sourceInstanceId);
      if (runtime.mode !== "auto"
        && !(input.internalLocalAction && event.sourceKind === "local_panel"
          && event.sourceInstanceId === "assistant-review")) {
        throw new Error(`Source actions can only be recorded in auto mode; current mode is ${runtime.mode}.`);
      }
      const existing = this.findSourceActionByEvent(input.sourceEventId);
      if (existing) return existing;
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO source_actions(
        id, source_event_id, source_kind, source_instance_id, mode, action, rationale,
        program_decision_json, semantic_decision_json,
        target_project_id, target_thread_id, target_ticket_id, created_at
      ) VALUES (?, ?, ?, ?, 'auto', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.id,
        event.id,
        event.sourceKind,
        event.sourceInstanceId,
        input.action,
        input.rationale.slice(0, 4000),
        JSON.stringify(input.programDecision),
        input.semanticDecision ? JSON.stringify(input.semanticDecision) : null,
        input.targetProjectId ?? null,
        input.targetThreadId ?? null,
        input.targetTicketId ?? null,
        now,
      );
      return this.findSourceActionByEvent(event.id)!;
    });
  }

  findSourceActionByEvent(sourceEventId: string): SourceActionRecord | null {
    const row = this.db.prepare("SELECT * FROM source_actions WHERE source_event_id=?")
      .get(sourceEventId) as Record<string, unknown> | undefined;
    return row ? this.sourceActionFromRow(row) : null;
  }

  listSourceActions(limit = 200): SourceActionRecord[] {
    const rows = this.db.prepare(`SELECT * FROM source_actions
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.sourceActionFromRow(row));
  }

  private sourceActionFromRow(row: Record<string, unknown>): SourceActionRecord {
    return {
      id: String(row.id),
      sourceEventId: String(row.source_event_id),
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      mode: "auto",
      action: String(row.action) as SourceActionRecord["action"],
      rationale: String(row.rationale),
      programDecision: JSON.parse(String(row.program_decision_json)) as SourceProgramFilterAudit,
      semanticDecision: row.semantic_decision_json
        ? JSON.parse(String(row.semantic_decision_json)) as SourceSemanticFilterAudit
        : null,
      targetProjectId: row.target_project_id ? String(row.target_project_id) : null,
      targetThreadId: row.target_thread_id ? String(row.target_thread_id) : null,
      targetTicketId: row.target_ticket_id ? String(row.target_ticket_id) : null,
      createdAt: String(row.created_at),
    };
  }

  recordSourceObservation(input: {
    id: string;
    sourceEventId: string;
    wouldAccept: boolean;
    wouldCreateTicket: boolean;
    proposedAction: string;
    rationale: string;
    programDecision?: SourceProgramFilterAudit;
    semanticDecision?: SourceSemanticFilterAudit | null;
    targetProjectId?: string | null;
    targetThreadId?: string | null;
    targetTicketId?: string | null;
  }): SourceObservationRecord {
    return this.transaction(() => {
      const event = this.getSourceInboxEvent(input.sourceEventId);
      const runtime = this.getSourceRuntime(event.sourceKind, event.sourceInstanceId);
      if (runtime.mode !== "observe") {
        throw new Error(`Source observations can only be recorded in observe mode; current mode is ${runtime.mode}.`);
      }
      const existing = this.db.prepare("SELECT * FROM source_observations WHERE source_event_id=?")
        .get(input.sourceEventId) as Record<string, unknown> | undefined;
      if (existing) return this.sourceObservationFromRow(existing);
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO source_observations(
        id, source_event_id, source_kind, source_instance_id, mode, event_type,
        would_accept, would_create_ticket, proposed_action, rationale,
        program_decision_json, semantic_decision_json,
        target_project_id, target_thread_id, target_ticket_id, created_at
      ) VALUES (?, ?, ?, ?, 'observe', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.id,
        event.id,
        event.sourceKind,
        event.sourceInstanceId,
        event.eventType,
        input.wouldAccept ? 1 : 0,
        input.wouldCreateTicket ? 1 : 0,
        input.proposedAction,
        input.rationale,
        JSON.stringify(input.programDecision ?? {
          accepted: input.wouldAccept,
          ruleId: "legacy",
          reason: input.rationale,
          candidateKind: input.wouldCreateTicket ? "candidate" : "ignored",
          targetProjectId: input.targetProjectId ?? null,
          targetThreadId: input.targetThreadId ?? null,
          targetTicketId: input.targetTicketId ?? null,
        }),
        input.semanticDecision ? JSON.stringify(input.semanticDecision) : null,
        input.targetProjectId ?? null,
        input.targetThreadId ?? null,
        input.targetTicketId ?? null,
        now,
      );
      return this.getSourceObservation(input.id);
    });
  }

  getSourceObservation(id: string): SourceObservationRecord {
    const row = this.db.prepare("SELECT * FROM source_observations WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Source observation not found: ${id}`);
    return this.sourceObservationFromRow(row);
  }

  hasSourceObservationForEvent(sourceEventId: string): boolean {
    return this.db.prepare(
      "SELECT 1 AS present FROM source_observations WHERE source_event_id=? LIMIT 1",
    ).get(sourceEventId) !== undefined;
  }

  recordSourceEvaluationFailure(input: {
    id: string;
    sourceEventId: string;
    stage: SourceEvaluationFailureRecord["stage"];
    error: string;
  }): SourceEvaluationFailureRecord {
    const event = this.getSourceInboxEvent(input.sourceEventId);
    const now = new Date().toISOString();
    const error = input.error.slice(0, 4000);
    this.db.prepare(`INSERT INTO source_evaluation_failures(
      id, source_event_id, source_kind, source_instance_id, stage, error, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      input.id,
      event.id,
      event.sourceKind,
      event.sourceInstanceId,
      input.stage,
      error,
      now,
    );
    return {
      id: input.id,
      sourceEventId: event.id,
      sourceKind: event.sourceKind,
      sourceInstanceId: event.sourceInstanceId,
      stage: input.stage,
      error,
      createdAt: now,
    };
  }

  listSourceEvaluationFailures(limit = 200): SourceEvaluationFailureRecord[] {
    const rows = this.db.prepare(`SELECT * FROM source_evaluation_failures
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      sourceEventId: String(row.source_event_id),
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      stage: String(row.stage) as SourceEvaluationFailureRecord["stage"],
      error: String(row.error),
      createdAt: String(row.created_at),
    }));
  }

  listSourceObservations(limit = 200): SourceObservationRecord[] {
    const rows = this.db.prepare(`SELECT * FROM source_observations
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.sourceObservationFromRow(row));
  }

  private sourceObservationFromRow(row: Record<string, unknown>): SourceObservationRecord {
    return {
      id: String(row.id),
      sourceEventId: String(row.source_event_id),
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      mode: String(row.mode) as Exclude<SourceMode, "auto">,
      eventType: String(row.event_type),
      wouldAccept: Number(row.would_accept) === 1,
      wouldCreateTicket: Number(row.would_create_ticket) === 1,
      proposedAction: String(row.proposed_action),
      rationale: String(row.rationale),
      programDecision: JSON.parse(String(row.program_decision_json ?? "{}")) as SourceProgramFilterAudit,
      semanticDecision: row.semantic_decision_json
        ? JSON.parse(String(row.semantic_decision_json)) as SourceSemanticFilterAudit
        : null,
      targetProjectId: row.target_project_id ? String(row.target_project_id) : null,
      targetThreadId: row.target_thread_id ? String(row.target_thread_id) : null,
      targetTicketId: row.target_ticket_id ? String(row.target_ticket_id) : null,
      createdAt: String(row.created_at),
    };
  }

  setSourceCursor(input: SourceCursor): SourceCursor {
    if (!SOURCE_KINDS.includes(input.sourceKind)) throw new Error(`Unsupported source kind: ${input.sourceKind}`);
    if (!input.sourceInstanceId || !input.stream) throw new Error("Source cursor requires instance and stream.");
    const cursorJson = JSON.stringify(input.cursor);
    if (Buffer.byteLength(cursorJson) > 64 * 1024) throw new Error("Source cursor exceeds 64 KiB.");
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO source_cursors(
      source_kind, source_instance_id, stream, cursor_json, updated_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_kind, source_instance_id, stream)
    DO UPDATE SET cursor_json=excluded.cursor_json, updated_at=excluded.updated_at`).run(
      input.sourceKind,
      input.sourceInstanceId,
      input.stream,
      cursorJson,
      now,
    );
    return this.getSourceCursor(input.sourceKind, input.sourceInstanceId, input.stream);
  }

  getSourceCursor(sourceKind: SourceKind, sourceInstanceId: string, stream: string): SourceCursor {
    const row = this.db.prepare(`SELECT * FROM source_cursors
      WHERE source_kind=? AND source_instance_id=? AND stream=?`)
      .get(sourceKind, sourceInstanceId, stream) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Source cursor not found: ${sourceKind}/${sourceInstanceId}/${stream}`);
    return {
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      stream: String(row.stream),
      cursor: JSON.parse(String(row.cursor_json)) as Record<string, unknown>,
      updatedAt: String(row.updated_at),
    };
  }

  listSourceCursors(sourceKind?: SourceKind, sourceInstanceId?: string): SourceCursor[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (sourceKind) {
      clauses.push("source_kind=?");
      values.push(sourceKind);
    }
    if (sourceInstanceId) {
      clauses.push("source_instance_id=?");
      values.push(sourceInstanceId);
    }
    const rows = this.db.prepare(`SELECT * FROM source_cursors
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY source_kind, source_instance_id, stream`).all(...values) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      stream: String(row.stream),
      cursor: JSON.parse(String(row.cursor_json)) as Record<string, unknown>,
      updatedAt: String(row.updated_at),
    }));
  }

  createFollowUpLink(input: {
    id: string;
    parentTicketId: string;
    followUpTicketId: string;
    parentMandateId?: string | null;
    parentFinalHead?: string | null;
    parentFinalTree?: string | null;
    sourceKind: SourceKind;
    sourceInstanceId: string;
    externalThreadKey: string;
    externalEventId: string;
  }): FollowUpLink {
    if (!SOURCE_KINDS.includes(input.sourceKind)) throw new Error(`Unsupported source kind: ${input.sourceKind}`);
    if (!input.sourceInstanceId.trim() || !input.externalThreadKey.trim() || !input.externalEventId.trim()) {
      throw new Error("A Follow-up Link requires source instance, external thread, and external event IDs.");
    }
    if (input.parentTicketId === input.followUpTicketId) throw new Error("A Follow-up Ticket cannot link to itself.");
    this.getTask(input.parentTicketId);
    this.getTask(input.followUpTicketId);
    const existing = this.db.prepare(`SELECT * FROM follow_up_links
      WHERE source_kind=? AND source_instance_id=? AND external_event_id=?`)
      .get(input.sourceKind, input.sourceInstanceId, input.externalEventId) as Record<string, unknown> | undefined;
    if (existing) {
      const link = this.followUpLinkFromRow(existing);
      if (link.parentTicketId !== input.parentTicketId || link.followUpTicketId !== input.followUpTicketId) {
        throw new Error(`External event ${input.externalEventId} is already linked to a different Follow-up pair.`);
      }
      return link;
    }
    let effective = {
      parentMandateId: input.parentMandateId ?? null,
      parentFinalHead: input.parentFinalHead ?? null,
      parentFinalTree: input.parentFinalTree ?? null,
    };
    const threadLinks = this.db.prepare(`SELECT * FROM follow_up_links
      WHERE source_kind=? AND source_instance_id=? AND external_thread_key=?
      ORDER BY created_at, id`)
      .all(input.sourceKind, input.sourceInstanceId, input.externalThreadKey) as unknown as Array<Record<string, unknown>>;
    if (threadLinks.length > 0) {
      const prior = this.followUpLinkFromRow(threadLinks[threadLinks.length - 1]!);
      // At most one Follow-up Ticket is active per external thread. Once that
      // Ticket is terminal a later event may open a new round, but a terminal
      // Ticket is never revived.
      const priorIsTerminal = (TERMINAL_TICKET_STATES as readonly string[]).includes(this.getTask(prior.followUpTicketId).state);
      if (!priorIsTerminal && (prior.parentTicketId !== input.parentTicketId || prior.followUpTicketId !== input.followUpTicketId)) {
        throw new Error("An external thread may retain only one active Follow-up Ticket.");
      }
      if (priorIsTerminal && prior.followUpTicketId === input.followUpTicketId) {
        throw new Error(`Follow-up Ticket ${input.followUpTicketId} is terminal and cannot be linked to a new event.`);
      }
      if (!priorIsTerminal) {
        effective = {
          parentMandateId: effective.parentMandateId ?? prior.parentMandateId,
          parentFinalHead: effective.parentFinalHead ?? prior.parentFinalHead,
          parentFinalTree: effective.parentFinalTree ?? prior.parentFinalTree,
        };
      }
    }
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO follow_up_links(
      id, parent_ticket_id, follow_up_ticket_id,
      parent_mandate_id, parent_final_head, parent_final_tree, source_kind,
      source_instance_id, external_thread_key, external_event_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id,
      input.parentTicketId,
      input.followUpTicketId,
      effective.parentMandateId,
      effective.parentFinalHead,
      effective.parentFinalTree,
      input.sourceKind,
      input.sourceInstanceId,
      input.externalThreadKey,
      input.externalEventId,
      now,
    );
    const row = this.db.prepare("SELECT * FROM follow_up_links WHERE id=?").get(input.id) as Record<string, unknown>;
    return this.followUpLinkFromRow(row);
  }

  listFollowUpLinks(parentTicketId?: string): FollowUpLink[] {
    const rows = parentTicketId
      ? this.db.prepare("SELECT * FROM follow_up_links WHERE parent_ticket_id=? ORDER BY created_at").all(parentTicketId)
      : this.db.prepare("SELECT * FROM follow_up_links ORDER BY created_at").all();
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.followUpLinkFromRow(row));
  }

  private followUpLinkFromRow(row: Record<string, unknown>): FollowUpLink {
    return {
      id: String(row.id),
      parentTicketId: String(row.parent_ticket_id),
      followUpTicketId: String(row.follow_up_ticket_id),
      parentMandateId: row.parent_mandate_id ? String(row.parent_mandate_id) : null,
      parentFinalHead: row.parent_final_head ? String(row.parent_final_head) : null,
      parentFinalTree: row.parent_final_tree ? String(row.parent_final_tree) : null,
      sourceKind: String(row.source_kind) as SourceKind,
      sourceInstanceId: String(row.source_instance_id),
      externalThreadKey: String(row.external_thread_key),
      externalEventId: String(row.external_event_id),
      createdAt: String(row.created_at),
    };
  }

  listTasks(limit = 100): TicketSummary[] {
    const rows = this.db.prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?").all(limit) as unknown as TaskRow[];
    return rows.map((row) => this.fromRow(row));
  }
  getTask(id: string): TicketDetail {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(id) as TaskRow | undefined;
    if (!row) throw new Error(`Ticket not found: ${id}`);
    return this.fromRow(row);
  }
  private fromRow(row: TaskRow): TicketDetail {
    const mandateRow = this.db.prepare("SELECT mandate_json FROM mandates WHERE ticket_id=? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1").get(row.id) as { mandate_json: string } | undefined;
    const contractRow = this.db.prepare("SELECT contract_json FROM task_contracts WHERE ticket_id=?").get(row.id) as { contract_json: string } | undefined;
    return {
      id: row.id, sourceEventId: row.source_event_id, projectId: row.project_id, requestText: row.request_text,
      state: row.state, approvalHash: row.approval_hash, baseCommit: row.base_commit, workspacePath: row.workspace_path,
      activeAssignmentId: row.active_assignment_id, failureReason: row.failure_reason, usage: this.getUsage(row.id),
      chainHops: Number(row.chain_hops ?? 0),
      createdAt: row.created_at, updatedAt: row.updated_at,
      proposal: row.proposal_json ? JSON.parse(row.proposal_json) as TaskProposal : null,
      contract: contractRow ? JSON.parse(contractRow.contract_json) as TicketDetail["contract"] : null,
      contractHash: row.contract_hash, mandate: mandateRow ? JSON.parse(mandateRow.mandate_json) as Mandate : null,
    };
  }
  updateTask(id: string, patch: Partial<Pick<TicketDetail, "state" | "approvalHash" | "baseCommit" | "workspacePath" | "activeAssignmentId" | "failureReason"> & { proposal: TaskProposal | null; contractHash: string | null }>): void {
    const columns: Record<string, string> = {
      state: "state", approvalHash: "approval_hash", baseCommit: "base_commit", workspacePath: "workspace_path",
      activeAssignmentId: "active_assignment_id", failureReason: "failure_reason", proposal: "proposal_json", contractHash: "contract_hash",
    };
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(patch)) {
      sets.push(`${columns[key]}=?`);
      values.push(key === "proposal" ? JSON.stringify(value) : value as SQLInputValue);
    }
    if (sets.length === 0) return;
    // P0-019: a state change on a mapped Ticket enters the unified work-item event stream in the
    // same (possibly nested) transaction. The source id names the exact transition, so rebuilding
    // the trail twice yields the same events. Waiting conditions are recorded as facts, never as
    // user todos; task_events.seq and plan event seq stay independent source ids.
    const previousState = patch.state === undefined ? null
      : (this.db.prepare("SELECT state FROM tasks WHERE id=?").get(id) as unknown as { state: string } | undefined)?.state ?? null;
    values.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(",")}, updated_at=? WHERE id=?`).run(...values);
    if (patch.state !== undefined && previousState !== null && previousState !== patch.state) {
      const mapping = this.db.prepare(
        "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
      ).get(id) as unknown as { item_id: string; revision: number } | undefined;
      if (mapping) {
        this.transaction(() => {
          this.appendWorkItemEvent({
            itemId: String(mapping.item_id), revision: Number(mapping.revision), kind: "ticket_state_changed",
            actor: "system", sourceKind: "task", sourceId: `task:${id}:${previousState}->${patch.state}`,
            payload: { ticketId: id, from: previousState, to: patch.state },
          });
        });
      }
    }
  }
  saveProposal(ticketId: string, proposal: TaskProposal): void {
    const state: TicketState = proposal.ambiguities.length ? "NEEDS_CLARIFICATION" : "AWAITING_CONFIRMATION";
    this.transaction(() => {
      this.updateTask(ticketId, { proposal, state, failureReason: proposal.ambiguities.join("\n") || null });
      this.appendEvent(ticketId, { type: "proposal_compiled", message: proposal.ambiguities.length ? "Clarification required." : "Proposal awaits Administrator confirmation." });
    });
  }
  saveContractAndQueue(mandate: Mandate): void {
    this.transaction(() => {
      const task = this.getTask(mandate.ticketId);
      if (task.state !== "AWAITING_CONFIRMATION") throw new Error(`Invalid approval state: ${task.state}`);
      const fullAccess = mandate.contract.remoteWrite === true && mandate.contract.productionAccess === true;
      if (fullAccess) {
        // The automatic principal is deliberately absent from the human allowlist: it only exists to
        // approve a start that the grant has already bounded, and it may never approve anything else.
        if (mandate.confirmedBy !== FULL_ACCESS_AUTO_PRINCIPAL) {
          throw new Error("Full-access start approval requires the dedicated automatic principal.");
        }
        const source = this.getSourceEventById(task.sourceEventId);
        if (source.metadata.createdBy !== "assistant") throw new Error("Only assistant-created Tickets can auto-start.");
        const grant = this.getFullAccessGrant(task.projectId);
        if (!grant.enabled || grant.epoch < 1 || grant.autoStartCount >= 3) throw new Error("Full-access grant is closed or exhausted.");
        const activatedAfter = grant.enabledAt !== null && source.receivedAt >= grant.enabledAt;
        if (!activatedAfter) throw new Error("Ticket predates the active full-access epoch.");
        const incremented = this.db.prepare("UPDATE full_access_grants SET auto_start_count=auto_start_count+1, updated_at=? WHERE project_id=? AND enabled=1 AND epoch=? AND auto_start_count<3")
          .run(new Date().toISOString(), task.projectId, grant.epoch);
        if (Number(incremented.changes) !== 1) throw new Error("Full-access automatic start was not counted; the grant moved underneath it.");
        this.appendFullAccessAudit(task.projectId, task.id, "AUTO_START", mandate.confirmedBy, grant.epoch, "Assistant Ticket auto-started by verified grant.");
      } else {
        assertHumanApprovalPrincipal(mandate.confirmedBy, "Task start approval");
      }
      const queueLimit = this.getFeatureFlags().multiWorker ? 20 : 3;
      const queued = Number((this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE state='QUEUED'").get() as { count: number }).count);
      if (queued >= queueLimit) throw new Error(`Queue capacity is ${queueLimit}.`);
      const now = new Date().toISOString();
      this.db.prepare("INSERT INTO task_contracts(ticket_id, contract_hash, contract_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(ticket_id) DO UPDATE SET contract_hash=excluded.contract_hash, contract_json=excluded.contract_json, created_at=excluded.created_at")
        .run(mandate.ticketId, mandate.contractHash, JSON.stringify(mandate.contract), now);
      this.db.prepare("INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(mandate.mandateId, mandate.ticketId, mandate.contractHash, mandate.approvalHash, JSON.stringify(mandate), now);
      this.db.prepare("UPDATE usage_records SET mandate_id=? WHERE ticket_id=? AND mandate_id IS NULL").run(mandate.mandateId, mandate.ticketId);
      this.db.prepare("UPDATE usage_reservations SET mandate_id=? WHERE ticket_id=? AND mandate_id IS NULL").run(mandate.mandateId, mandate.ticketId);
      this.updateTask(mandate.ticketId, { state: "QUEUED", contractHash: mandate.contractHash, approvalHash: mandate.approvalHash, baseCommit: mandate.contract.baseCommit, failureReason: null });
      this.appendEvent(mandate.ticketId, { type: "approved", level: "success", message: "Mandate approved and ticket queued.", data: { approvalHash: mandate.approvalHash } });
    });
  }
  getFullAccessGrant(projectId: string): FullAccessGrant {
    const row = this.db.prepare("SELECT * FROM full_access_grants WHERE project_id=?").get(projectId) as Record<string, unknown> | undefined;
    if (!row) {
      return { projectId, enabled: false, epoch: 0, autoStartCount: 0, enabledBy: null, enabledAt: null, disabledBy: null, disabledAt: null, updatedAt: "" };
    }
    return {
      projectId: String(row.project_id), enabled: Number(row.enabled) === 1, epoch: Number(row.epoch),
      autoStartCount: Number(row.auto_start_count), enabledBy: row.enabled_by ? String(row.enabled_by) : null,
      enabledAt: row.enabled_at ? String(row.enabled_at) : null, disabledBy: row.disabled_by ? String(row.disabled_by) : null,
      disabledAt: row.disabled_at ? String(row.disabled_at) : null, updatedAt: String(row.updated_at),
    };
  }

  setFullAccessGrant(projectId: string, enabled: boolean, actor: string): FullAccessGrant {
    assertHumanApprovalPrincipal(actor, "Full-access grant change");
    return this.transaction(() => {
      const now = new Date().toISOString();
      const current = this.getFullAccessGrant(projectId);
      const epoch = enabled ? current.epoch + 1 : current.epoch;
      const autoStartCount = enabled ? 0 : current.autoStartCount;
      this.db.prepare(`INSERT INTO full_access_grants
        (project_id,enabled,epoch,auto_start_count,enabled_by,enabled_at,disabled_by,disabled_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled,epoch=excluded.epoch,
          auto_start_count=excluded.auto_start_count,enabled_by=excluded.enabled_by,enabled_at=excluded.enabled_at,
          disabled_by=excluded.disabled_by,disabled_at=excluded.disabled_at,updated_at=excluded.updated_at`)
        .run(projectId, enabled ? 1 : 0, epoch, autoStartCount,
          enabled ? actor : null, enabled ? now : null, enabled ? null : actor, enabled ? null : now, now);
      this.appendFullAccessAudit(projectId, null, enabled ? "ENABLED" : "DISABLED", actor, epoch,
        enabled ? "Full access enabled; new epoch starts with zero automatic approvals." : "Full access disabled; new automatic starts are blocked.");
      return this.getFullAccessGrant(projectId);
    });
  }

  /** Audit an automatic start the grant authorised but the router could not complete. */
  recordFullAccessRefusal(projectId: string, ticketId: string, detail: string): void {
    const grant = this.getFullAccessGrant(projectId);
    this.appendFullAccessAudit(projectId, ticketId, "AUTO_START_REFUSED", FULL_ACCESS_AUTO_PRINCIPAL, grant.epoch, detail.slice(0, 1000));
  }

  listFullAccessAudit(projectId?: string, limit = 100): FullAccessAudit[] {    const rows = projectId
      ? this.db.prepare("SELECT * FROM full_access_audit WHERE project_id=? ORDER BY seq DESC LIMIT ?").all(projectId, limit)
      : this.db.prepare("SELECT * FROM full_access_audit ORDER BY seq DESC LIMIT ?").all(limit);
    return (rows as Array<Record<string, unknown>>).map((row) => ({
      seq: Number(row.seq), projectId: String(row.project_id), ticketId: row.ticket_id ? String(row.ticket_id) : null,
      action: String(row.action) as FullAccessAudit["action"], actor: String(row.actor), epoch: Number(row.epoch),
      detail: String(row.detail), createdAt: String(row.created_at),
    }));
  }

  private appendFullAccessAudit(projectId: string, ticketId: string | null, action: FullAccessAudit["action"], actor: string, epoch: number, detail: string): void {
    this.db.prepare("INSERT INTO full_access_audit(project_id,ticket_id,action,actor,epoch,detail,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(projectId, ticketId, action, actor, epoch, detail, new Date().toISOString());
  }

  /** Attach a Mandate to a Ticket without the QUEUED transition, for repair paths that re-queue explicitly. */
  saveContractForRepair(mandate: Mandate): void {    this.transaction(() => {
      const task = this.getTask(mandate.ticketId);
      const now = new Date().toISOString();
      this.db.prepare("INSERT INTO task_contracts(ticket_id, contract_hash, contract_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(ticket_id) DO UPDATE SET contract_hash=excluded.contract_hash, contract_json=excluded.contract_json, created_at=excluded.created_at")
        .run(mandate.ticketId, mandate.contractHash, JSON.stringify(mandate.contract), now);
      this.db.prepare("INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(mandate.mandateId, mandate.ticketId, mandate.contractHash, mandate.approvalHash, JSON.stringify(mandate), now);
      this.updateTask(mandate.ticketId, { contractHash: mandate.contractHash, approvalHash: mandate.approvalHash, baseCommit: mandate.contract.baseCommit });
    });
  }
  appendEvent(ticketId: string, event: { type: string; level?: TaskEvent["level"]; message: string; data?: Record<string, unknown> }): TaskEvent {
    const now = new Date().toISOString();
    const result = this.db.prepare("INSERT INTO task_events(ticket_id, type, level, message, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(ticketId, event.type, event.level ?? "info", event.message, event.data ? JSON.stringify(event.data) : null, now);
    return { seq: Number(result.lastInsertRowid), ticketId, type: event.type, level: event.level ?? "info", message: event.message, ...(event.data ? { data: event.data } : {}), createdAt: now };
  }
  listEvents(ticketId: string, after = 0): TaskEvent[] {
    const rows = this.db.prepare("SELECT * FROM task_events WHERE ticket_id=? AND seq>? ORDER BY seq").all(ticketId, after) as unknown as Array<{ seq: number; ticket_id: string; type: string; level: TaskEvent["level"]; message: string; data_json: string | null; created_at: string }>;
    return rows.map((row) => ({ seq: Number(row.seq), ticketId: row.ticket_id, type: row.type, level: row.level, message: row.message, ...(row.data_json ? { data: JSON.parse(row.data_json) as Record<string, unknown> } : {}), createdAt: row.created_at }));
  }
  createAssignment(ticketId: string, mandateId: string, workerSlot = "worker-1"): { id: string; leaseGeneration: number; workerSlot: string } {
    return this.transaction(() => {
      if (!/^worker-[1-4]$/.test(workerSlot)) throw new Error("Worker slot must be worker-1 through worker-4.");
      const task = this.getTask(ticketId);
      if (task.state !== "QUEUED") throw new Error(`Cannot create an Assignment from Ticket state ${task.state}.`);
      if (task.mandate?.mandateId !== mandateId) throw new Error("Assignment Mandate does not match the active Ticket Mandate.");
      if (this.isWorkerSlotOccupied(workerSlot)) throw new Error(`Worker slot ${workerSlot} is occupied.`);
      const id = randomUUID();
      const generation = Number((this.db.prepare("SELECT COALESCE(MAX(lease_generation),0)+1 AS generation FROM assignments WHERE ticket_id=?").get(ticketId) as { generation: number }).generation);
      const now = new Date().toISOString();
      this.db.prepare("INSERT INTO assignments(id, ticket_id, mandate_id, lease_generation, worker_slot, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'PREPARING', ?, ?)")
        .run(id, ticketId, mandateId, generation, workerSlot, now, now);
      this.updateTask(ticketId, { state: "PREPARING", activeAssignmentId: id });
      return { id, leaseGeneration: generation, workerSlot };
    });
  }
  getAssignment(id: string): Assignment {
    const row = this.db.prepare("SELECT * FROM assignments WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Assignment not found: ${id}`);
    return this.assignmentFromRow(row);
  }
  getActiveAssignment(ticketId: string): Assignment | null {
    const row = this.db.prepare(`SELECT * FROM assignments WHERE ticket_id=? AND state IN
      ('PREPARING','RUNNING','WAITING_USER','VERIFYING','REVIEWING') ORDER BY created_at DESC LIMIT 1`).get(ticketId) as Record<string, unknown> | undefined;
    return row ? this.assignmentFromRow(row) : null;
  }
  getLatestAssignment(ticketId: string): Assignment | null {
    const row = this.db.prepare("SELECT * FROM assignments WHERE ticket_id=? ORDER BY created_at DESC, lease_generation DESC LIMIT 1").get(ticketId) as Record<string, unknown> | undefined;
    return row ? this.assignmentFromRow(row) : null;
  }
  getRecoveryAssignment(ticketId: string): Assignment | null {
    const row = this.db.prepare("SELECT * FROM assignments WHERE ticket_id=? AND workspace_digest IS NOT NULL ORDER BY created_at DESC, lease_generation DESC LIMIT 1").get(ticketId) as Record<string, unknown> | undefined;
    return row ? this.assignmentFromRow(row) : null;
  }
  listAssignments(ticketId: string): Assignment[] {
    const rows = this.db.prepare("SELECT * FROM assignments WHERE ticket_id=? ORDER BY created_at, lease_generation").all(ticketId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.assignmentFromRow(row));
  }
  private assignmentFromRow(row: Record<string, unknown>): Assignment {
    return {
      id: String(row.id), ticketId: String(row.ticket_id), mandateId: String(row.mandate_id),
      leaseGeneration: Number(row.lease_generation), workerSlot: row.worker_slot ? String(row.worker_slot) : null, state: String(row.state),
      sessionPath: row.session_path ? String(row.session_path) : null,
      sessionCursor: row.session_cursor ? String(row.session_cursor) : null,
      workspaceDigest: row.workspace_digest ? String(row.workspace_digest) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }
  updateAssignment(id: string, patch: Partial<Pick<Assignment, "state" | "sessionPath" | "sessionCursor" | "workspaceDigest">>): void {
    const columns = { state: "state", sessionPath: "session_path", sessionCursor: "session_cursor", workspaceDigest: "workspace_digest" };
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(patch)) {
      sets.push(`${columns[key as keyof typeof columns]}=?`);
      values.push(value as SQLInputValue);
    }
    if (!sets.length) return;
    values.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE assignments SET ${sets.join(",")}, updated_at=? WHERE id=?`).run(...values);
  }
  nextQueued(): TicketDetail | null {
    const row = this.db.prepare("SELECT id FROM tasks WHERE state='QUEUED' ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
    return row ? this.getTask(row.id) : null;
  }
  hasActiveAssignment(workerSlot?: string): boolean {
    return workerSlot
      ? Boolean(this.db.prepare(`SELECT 1 FROM assignments WHERE worker_slot=? AND state IN
        ('PREPARING','RUNNING','WAITING_USER','VERIFYING','REVIEWING') LIMIT 1`).get(workerSlot))
      : Boolean(this.db.prepare(`SELECT 1 FROM assignments WHERE state IN
        ('PREPARING','RUNNING','WAITING_USER','VERIFYING','REVIEWING') LIMIT 1`).get());
  }
  listActiveAssignments(): Assignment[] {
    const rows = this.db.prepare(`SELECT * FROM assignments WHERE state IN
      ('PREPARING','RUNNING','WAITING_USER','VERIFYING','REVIEWING') ORDER BY created_at`).all() as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.assignmentFromRow(row));
  }
  listAvailableWorkerSlots(size: 1 | 2 | 4): string[] {
    return Array.from({ length: size }, (_, index) => `worker-${index + 1}`)
      .filter((slot) => !this.isWorkerSlotOccupied(slot));
  }

  createAgentNode(input: {
    id?: string;
    ticketId: string;
    parentAgentId: string | null;
    parentAssignmentId: string;
    workerSlot: string;
    mode: AgentMode;
    role?: AgentRole;
    selfCapabilities?: AgentCapability[];
    delegationCapabilities?: AgentCapability[];
    executor?: ExecutorKind;
    profileId?: string | null;
    profile?: ExecutorProfileSnapshot | null;
    depth: number;
    leaseGeneration: number;
    goal: string;
    allowedRoots: string[];
  }): AgentNode {
    return this.transaction(() => {
      if (!/^worker-[1-8]$/.test(input.workerSlot)) throw new Error("Agent worker slot must be worker-1 through worker-8.");
      if (!Number.isInteger(input.depth) || input.depth < 0 || input.depth > 2) throw new Error("AGENT_DEPTH_LIMIT");
      if (!input.goal.trim() || input.goal.length > 4000) throw new Error("Agent goal must be 1-4000 characters.");
      const executor = input.executor ?? "pi";
      this.assertExecutorEnabled(executor);
      if (input.profile && input.profile.executorKind !== executor) throw new Error("AGENT_PROFILE_EXECUTOR_MISMATCH");
      if (input.profile && input.profile.profileId !== input.profileId) throw new Error("AGENT_PROFILE_BINDING");
      const task = this.getTask(input.ticketId);
      const assignment = this.getAssignment(input.parentAssignmentId);
      const allowedTaskState = input.depth === 0 && input.parentAgentId === null
        ? ["PREPARING", "RUNNING"].includes(task.state)
        : task.state === "RUNNING";
      if (!allowedTaskState || task.activeAssignmentId !== assignment.id) throw new Error("AGENT_PARENT_NOT_ACTIVE");
      if (assignment.ticketId !== input.ticketId || assignment.leaseGeneration !== input.leaseGeneration) throw new Error("AGENT_LEASE_FENCE");

      const expectedRoots = task.contract?.allowedRoots ?? [];
      const allowedRoots = [...new Set(input.allowedRoots.map((root) => root.trim()).filter(Boolean))];
      if (allowedRoots.length === 0) throw new Error("AGENT_ALLOWED_ROOTS_REQUIRED");
      for (const root of allowedRoots) {
        if (!expectedRoots.includes(root)) throw new Error("AGENT_PERMISSION_EXPANSION");
      }

      const role = input.role ?? "standard";
      const defaults = role === "coordinator" ? coordinatorCapabilities() : standardCapabilities(input.mode);
      const selfCapabilities = normalizeCapabilities(input.selfCapabilities ?? defaults.selfCapabilities);
      const delegationCapabilities = normalizeCapabilities(
        input.delegationCapabilities ?? defaults.delegationCapabilities,
      );
      if (role === "coordinator") {
        if (input.parentAgentId !== null || input.depth !== 0) throw new Error("AGENT_COORDINATOR_MUST_BE_ROOT");
        if (input.mode !== "read_only") throw new Error("AGENT_COORDINATOR_SELF_WRITE_FORBIDDEN");
        if (!this.getFeatureFlags().teamOrchestrator) throw new Error("Team orchestrator is disabled by the current Feature Flag.");
        if (!task.mandate || task.mandate.mandateId !== assignment.mandateId) throw new Error("AGENT_COORDINATOR_MANDATE_REQUIRED");
        if (!selfCapabilities.includes("team:plan") || !selfCapabilities.includes("team:status")) {
          throw new Error("AGENT_COORDINATOR_PLAN_CAPABILITY_REQUIRED");
        }
        if (selfCapabilities.includes("workspace:write") || selfCapabilities.includes("command:run")) {
          throw new Error("AGENT_COORDINATOR_SELF_WRITE_FORBIDDEN");
        }
        if (!delegationCapabilities.includes("workspace:write")) {
          throw new Error("AGENT_COORDINATOR_DELEGATION_CAPABILITY_REQUIRED");
        }
      } else {
        if (!selfCapabilities.every((capability) => defaults.selfCapabilities.includes(capability))) {
          throw new Error("AGENT_SELF_CAPABILITY_EXPANSION");
        }
        if (!delegationCapabilities.every((capability) => defaults.delegationCapabilities.includes(capability))) {
          throw new Error("AGENT_DELEGATION_CAPABILITY_EXPANSION");
        }
      }
      const capabilityHash = sha256(canonicalJson({
        role,
        mode: input.mode,
        allowedRoots,
        selfCapabilities,
        delegationCapabilities,
      }));

      if (input.parentAgentId) {
        const parent = this.getAgentNode(input.parentAgentId);
        if (parent.ticketId !== input.ticketId || parent.parentAssignmentId !== input.parentAssignmentId) throw new Error("AGENT_PARENT_BINDING");
        if (!["STARTING", "RUNNING", "WAITING_CHILD"].includes(parent.state)) throw new Error("AGENT_PARENT_TERMINAL");
        if (input.depth !== parent.depth + 1) throw new Error("AGENT_DEPTH_BINDING");
        const coordinatorDelegation = parent.role === "coordinator"
          && parent.selfCapabilities.includes("agent:delegate:write")
          && parent.delegationCapabilities.includes("workspace:write");
        if (parent.mode === "read_only" && input.mode !== "read_only" && !coordinatorDelegation) {
          throw new Error("AGENT_PERMISSION_EXPANSION");
        }
        if (input.mode === "write" && parent.mode === "write" &&
            !parent.delegationCapabilities.includes("workspace:write")) {
          throw new Error("AGENT_PERMISSION_EXPANSION");
        }
        if (allowedRoots.some((root) => !parent.allowedRoots.includes(root))) throw new Error("AGENT_PERMISSION_EXPANSION");
        const activeChildren = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM agent_nodes
          WHERE parent_agent_id=? AND state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED')`).get(parent.id) as { count: number }).count);
        if (activeChildren >= 3) throw new Error("AGENT_FANOUT_LIMIT");
      } else if (input.depth !== 0) {
        throw new Error("AGENT_ROOT_DEPTH");
      }

      const activeAgents = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM agent_nodes
        WHERE state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED')`).get() as { count: number }).count);
      if (activeAgents >= 8) throw new Error("AGENT_GLOBAL_LIMIT");
      if (this.hasActiveAgent(input.workerSlot) || this.hasRunningBackgroundJob(input.workerSlot)) {
        throw new Error("AGENT_SLOT_BUSY");
      }
      // A root Agent shares its parent Assignment's slot. Every subagent slot must be otherwise free.
      const sharesParentAssignmentSlot = input.depth === 0 && assignment.workerSlot === input.workerSlot;
      if (this.hasActiveAssignment(input.workerSlot) && !sharesParentAssignmentSlot) throw new Error("AGENT_SLOT_BUSY");

      const id = input.id ?? randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO agent_nodes(
        id, ticket_id, parent_agent_id, parent_assignment_id, worker_slot, agent_mode, agent_role,
        self_capabilities_json, delegation_capabilities_json, capability_hash,
        executor, profile_id, profile_json, depth, lease_generation, goal, state, allowed_roots_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STARTING', ?, ?, ?)`)
        .run(id, input.ticketId, input.parentAgentId, input.parentAssignmentId, input.workerSlot, input.mode,
          role, JSON.stringify(selfCapabilities), JSON.stringify(delegationCapabilities), capabilityHash,
          executor, input.profileId ?? null, input.profile ? JSON.stringify(input.profile) : null,
          input.depth, input.leaseGeneration, input.goal, JSON.stringify(allowedRoots), now, now);
      this.appendEvent(input.ticketId, {
        type: "agent_node_created",
        message: "AgentNode persisted.",
        data: {
          agentNodeId: id, parentAgentId: input.parentAgentId, workerSlot: input.workerSlot,
          mode: input.mode, role, executor, profileId: input.profileId ?? null, depth: input.depth,
          capabilityHash,
        },
      });
      return this.getAgentNode(id);
    });
  }

  getAgentNode(id: string): AgentNode {
    const row = this.db.prepare("SELECT * FROM agent_nodes WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`AgentNode not found: ${id}`);
    return this.agentNodeFromRow(row);
  }

  listAgentNodes(ticketId: string): AgentNode[] {
    const rows = this.db.prepare("SELECT * FROM agent_nodes WHERE ticket_id=? ORDER BY created_at, id").all(ticketId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.agentNodeFromRow(row));
  }

  listActiveAgentNodes(ticketId?: string): AgentNode[] {
    const rows = ticketId
      ? this.db.prepare(`SELECT * FROM agent_nodes WHERE ticket_id=? AND state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED') ORDER BY created_at`).all(ticketId)
      : this.db.prepare(`SELECT * FROM agent_nodes WHERE state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED') ORDER BY created_at`).all();
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.agentNodeFromRow(row));
  }

  getRootAgentNode(assignmentId: string): AgentNode | null {
    const row = this.db.prepare("SELECT * FROM agent_nodes WHERE parent_assignment_id=? AND parent_agent_id IS NULL ORDER BY created_at LIMIT 1")
      .get(assignmentId) as Record<string, unknown> | undefined;
    return row ? this.agentNodeFromRow(row) : null;
  }

  /**
   * The root of a Ticket's tree without needing an assignment pointer. Restart reconciliation sets
   * active_assignment_id to null, so the assignment-keyed lookup above cannot find the root exactly when the
   * question "did this tree already finish?" matters most.
   */
  getRootAgentNodeForTicket(ticketId: string): AgentNode | null {
    const row = this.db.prepare("SELECT * FROM agent_nodes WHERE ticket_id=? AND parent_agent_id IS NULL ORDER BY created_at DESC LIMIT 1")
      .get(ticketId) as Record<string, unknown> | undefined;
    return row ? this.agentNodeFromRow(row) : null;
  }

  /** Whether any node in this Ticket's tree has already had its changes merged into a parent workspace. */
  hasMergedAgentChanges(ticketId: string): boolean {
    const row = this.db.prepare(
      "SELECT 1 AS hit FROM agent_nodes WHERE ticket_id=? AND report_json IS NOT NULL AND json_extract(report_json,'$.merge') IS NOT NULL LIMIT 1",
    ).get(ticketId) as { hit?: number } | undefined;
    return row !== undefined;
  }

  listAvailableAgentWorkerSlots(size: 1 | 2 | 4 | 8): string[] {
    return Array.from({ length: size }, (_, index) => `worker-${index + 1}`)
      .filter((slot) => !this.isWorkerSlotOccupied(slot));
  }

  assertNoActiveAgentsOrJobs(ticketId: string): void {
    const agents = this.listActiveAgentNodes(ticketId);
    const jobs = this.listActiveBackgroundJobs(ticketId);
    if (agents.length || jobs.length) {
      throw new Error(`PARENT_COMPLETION_BLOCKED agents=${agents.length} jobs=${jobs.length}`);
    }
  }

  updateAgentNode(id: string, patch: Partial<Pick<AgentNode,
    "state" | "sessionPath" | "sessionCursor" | "workspacePath" | "workspaceDigest" | "baselineHead" | "error"
  >>): void {
    const columns = {
      state: "state", sessionPath: "session_path", sessionCursor: "session_cursor", workspacePath: "workspace_path",
      workspaceDigest: "workspace_digest", baselineHead: "baseline_head", error: "error",
    };
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(patch)) {
      sets.push(`${columns[key as keyof typeof columns]}=?`);
      values.push(value as SQLInputValue);
    }
    if (!sets.length) return;
    values.push(new Date().toISOString(), id);
    const result = this.db.prepare(`UPDATE agent_nodes SET ${sets.join(",")}, updated_at=? WHERE id=?`).run(...values);
    if (Number(result.changes) !== 1) throw new Error(`AgentNode not found: ${id}`);
  }

  claimAgentWake(id: string): boolean {
    const result = this.db.prepare("UPDATE agent_nodes SET state='RUNNING', error=NULL, updated_at=? WHERE id=? AND state='WAITING_CHILD'")
      .run(new Date().toISOString(), id);
    return Number(result.changes) === 1;
  }

  /**
   * One adjudication per AgentNode.
   *
   * S24 showed two modules reaching opposite terminal verdicts for the same interrupted node - the
   * supervisor failing it while a late bound report completed it - and whichever finished the other simply
   * found a terminal row and said nothing, so the record could not say which decision stood or why. This
   * writes the verdict together with the basis for it, and a second attempt after the first is recorded as
   * ignored rather than silently dropped or allowed to overwrite.
   *
   * Rows that were already terminal before this column existed keep a NULL basis. Guessing a reason for a
   * decision that was never recorded would make the audit trail look complete when it is not.
   */
  private adjudicateAgentTerminal(
    node: AgentNode,
    to: AgentNodeState,
    basis: string,
    write: (timestamp: string) => void,
  ): boolean {
    if (TERMINAL_AGENT_STATES.includes(node.state)) {
      if (node.adjudicatedAt !== null || node.adjudicationBasis !== null) {
        this.appendEvent(node.ticketId, {
          type: "agent_terminal_adjudication_ignored",
          level: "warn",
          message: "AgentNode already carries a terminal adjudication; the second decision was not applied.",
          data: {
            agentNodeId: node.id, existingState: node.state, existingBasis: node.adjudicationBasis,
            attemptedState: to, attemptedBasis: basis,
          },
        });
      }
      return false;
    }
    if (!basis.trim()) throw new Error("Agent terminal adjudication requires a non-empty basis.");
    const timestamp = new Date().toISOString();
    write(timestamp);
    this.db.prepare("UPDATE agent_nodes SET adjudicated_at=?, adjudication_basis=? WHERE id=?")
      .run(timestamp, basis.slice(0, 500), node.id);
    return true;
  }

  completeAgentNode(id: string, report: AgentReport, basis = "verified_agent_report"): AgentNode {
    return this.transaction(() => {
      const node = this.getAgentNode(id);
      if (!["STARTING", "RUNNING", "WAITING_CHILD", "INTERRUPTED"].includes(node.state)) throw new Error("AGENT_REPORT_TERMINAL");
      if (report.schemaVersion !== "0.1" || report.agentNodeId !== node.id || report.ticketId !== node.ticketId ||
          report.parentAgentId !== node.parentAgentId || report.assignmentId !== node.parentAssignmentId ||
          report.mode !== node.mode || report.goal !== node.goal ||
          report.executor !== node.executor || report.profileId !== node.profileId) {
        throw new Error("AGENT_REPORT_BINDING");
      }
      if (!/^[a-f0-9]{64}$/.test(report.workspaceDigest) || report.workspaceDigest !== node.workspaceDigest) {
        throw new Error("AGENT_REPORT_WORKSPACE_DIGEST");
      }
      if ((report.baselineHead ?? null) !== node.baselineHead) throw new Error("AGENT_REPORT_BASELINE");
      if ((report.sessionPath ?? null) !== node.sessionPath) throw new Error("AGENT_REPORT_SESSION");
      if ((report.sessionCursor ?? null) !== node.sessionCursor) throw new Error("AGENT_REPORT_CURSOR");
      const recorded = this.getAgentNodeUsage(node.ticketId, node.id);
      if (canonicalJson(report.usage) !== canonicalJson(recorded)) throw new Error("AGENT_REPORT_USAGE_MISMATCH");
      // Every check above has to pass before this line is reached: a report that fails binding, digest,
      // baseline, session, cursor or usage throws here and the caller turns that into FAILED. COMPLETED is
      // never granted on a partially verified report, which is the first of the operator's three conditions.
      const applied = this.adjudicateAgentTerminal(node, "COMPLETED", basis, (timestamp) => {
        this.db.prepare("UPDATE agent_nodes SET state='COMPLETED', report_json=?, error=NULL, updated_at=? WHERE id=?")
          .run(JSON.stringify(report), timestamp, id);
        this.appendEvent(node.ticketId, {
          type: "agent_report_completed",
          level: "success",
          message: "Bound AgentReport persisted.",
          data: { agentNodeId: id, parentAgentId: node.parentAgentId, workspaceDigest: report.workspaceDigest, changedFiles: report.changedFiles.length, basis },
        });
      });
      if (!applied) throw new Error("AGENT_REPORT_TERMINAL");
      return this.getAgentNode(id);
    });
  }

  failAgentNode(id: string, reason: string, basis = "worker_failed"): void {
    this.transaction(() => {
      const node = this.getAgentNode(id);
      // No early return here. The previous version left without a trace when a node was already terminal,
      // which is exactly the silence that made the S24 double-decision unreadable: the adjudicator below
      // refuses the rewrite and records the attempt, so the loser of the race is visible in the audit.
      this.adjudicateAgentTerminal(node, "FAILED", basis, (timestamp) => {
        this.db.prepare("UPDATE agent_nodes SET state='FAILED', error=?, updated_at=? WHERE id=?")
          .run(reason.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 4000), timestamp, id);
        this.appendEvent(node.ticketId, {
          type: "agent_node_failed", level: "error", message: "AgentNode failed.",
          data: { agentNodeId: id, reason: reason.slice(0, 1000), basis },
        });
      });
    });
  }

  cancelAgentTree(agentNodeId: string, reason: string): string[] {
    return this.transaction(() => {
      const root = this.getAgentNode(agentNodeId);
      const rows = this.db.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM agent_nodes WHERE id=?
        UNION ALL
        SELECT child.id FROM agent_nodes child JOIN tree ON child.parent_agent_id=tree.id
      ) SELECT id FROM tree`).all(agentNodeId) as unknown as Array<{ id: string }>;
      const ids = rows.map((row) => row.id);
      const now = new Date().toISOString();
      const placeholders = ids.map(() => "?").join(",");
      // Cancellation is a terminal verdict too, so it goes through the same adjudication as completion and
      // failure and gets a recorded basis. The previous bulk UPDATE wrote CANCELLED with no basis at all,
      // which the architecture probe found the moment it counted writes against adjudications.
      // Nodes already terminal are filtered out first rather than adjudicated and refused, because a
      // cascade over a whole tree would bury the audit in ignored entries for states nobody changed.
      const pending = this.db.prepare(
        `SELECT * FROM agent_nodes WHERE id IN (${placeholders}) AND state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED')`,
      ).all(...ids) as unknown as Array<Record<string, unknown>>;
      for (const row of pending) {
        const node = this.agentNodeFromRow(row);
        const safeReason = reason.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 4000);
        this.adjudicateAgentTerminal(node, "CANCELLED", "cancelled_by_administrator", (timestamp) => {
          this.db.prepare("UPDATE agent_nodes SET state='CANCELLED', error=?, updated_at=? WHERE id=?")
            .run(safeReason, timestamp, node.id);
        });
      }
      this.db.prepare(`UPDATE background_jobs SET state='STOPPED', error=?, ended_at=?, updated_at=?
        WHERE agent_node_id IN (${placeholders}) AND state IN ('QUEUED','RUNNING')`)
        .run(reason.slice(0, 4000), now, now, ...ids);
      if (root.role === "coordinator" && root.depth === 0) {
        this.db.prepare(`UPDATE team_plans SET state='CANCELLED', updated_at=?
          WHERE ticket_id=? AND state IN ('ACTIVE','READY_FOR_FINALIZATION')`).run(now, root.ticketId);
        this.db.prepare(`UPDATE team_steps SET state='CANCELLED', error=?, updated_at=?
          WHERE ticket_id=? AND state IN ('PLANNED','WAITING_DEPENDENCY','READY','RUNNING')`)
          .run(reason.slice(0, 4000), now, root.ticketId);
        this.db.prepare(`UPDATE executor_runs SET state='CANCELLED', error=?, updated_at=?
          WHERE plan_id IN (SELECT id FROM team_plans WHERE ticket_id=?) AND state='RUNNING'`)
          .run(reason.slice(0, 4000), now, root.ticketId);
      }
      this.appendEvent(root.ticketId, {
        type: "agent_tree_cancelled",
        level: "warn",
        message: "Agent cancellation tree applied.",
        data: { rootAgentNodeId: agentNodeId, agentNodeIds: ids, reason: reason.slice(0, 1000) },
      });
      return ids;
    });
  }

  getAgentNodeUsage(ticketId: string, agentNodeId: string): BudgetUsage["tokens"] {
    const row = this.db.prepare(`SELECT COALESCE(SUM(input),0) input, COALESCE(SUM(output),0) output,
      COALESCE(SUM(cache_read),0) cacheRead, COALESCE(SUM(cache_write),0) cacheWrite, COALESCE(SUM(total),0) total
      FROM usage_records WHERE ticket_id=? AND agent_node_id=?`).get(ticketId, agentNodeId) as {
        input: number; output: number; cacheRead: number; cacheWrite: number; total: number;
      };
    return {
      input: Number(row.input), output: Number(row.output), cacheRead: Number(row.cacheRead),
      cacheWrite: Number(row.cacheWrite), total: Number(row.total),
    };
  }

  createTeamPlan(input: {
    ticketId: string;
    assignmentId: string;
    rootAgentId: string;
    mandateId: string;
    goal: string;
    planDigest: string;
    maxRepairRounds: number;
    steps: Array<{
      key: string;
      name: string;
      goal: string;
      executor: ExecutorKind;
      profileId: string;
      profile: ExecutorProfileSnapshot;
      mode: AgentMode;
      purpose: TeamStepPurpose;
      required: boolean;
      dependsOn: string[];
      acceptance: string[];
      maxAttempts: number;
    }>;
  }): TeamPlan {
    return this.transaction(() => {
      const task = this.getTask(input.ticketId);
      const assignment = this.getAssignment(input.assignmentId);
      const root = this.getAgentNode(input.rootAgentId);
      if (!task.mandate || task.mandate.mandateId !== input.mandateId || assignment.mandateId !== input.mandateId) {
        throw new Error("TEAM_PLAN_MANDATE_BINDING");
      }
      if (task.state !== "RUNNING" || task.activeAssignmentId !== assignment.id) throw new Error("TEAM_PLAN_TASK_NOT_ACTIVE");
      if (root.role !== "coordinator" || root.depth !== 0 || root.parentAgentId !== null ||
          root.ticketId !== task.id || root.parentAssignmentId !== assignment.id ||
          !["STARTING", "RUNNING", "WAITING_CHILD"].includes(root.state)) {
        throw new Error("TEAM_PLAN_COORDINATOR_BINDING");
      }
      if (!root.selfCapabilities.includes("team:plan")) throw new Error("TEAM_PLAN_CAPABILITY_REQUIRED");
      if (!/^[a-f0-9]{64}$/.test(input.planDigest)) throw new Error("TEAM_PLAN_DIGEST_INVALID");
      if (!Number.isInteger(input.maxRepairRounds) || input.maxRepairRounds < 0 || input.maxRepairRounds > 2) {
        throw new Error("TEAM_PLAN_REPAIR_LIMIT");
      }
      if (input.steps.length === 0 || input.steps.length > 7) throw new Error("TEAM_PLAN_STEP_LIMIT");
      const keys = new Set<string>();
      for (const step of input.steps) {
        if (keys.has(step.key)) throw new Error(`TEAM_PLAN_DUPLICATE_STEP: ${step.key}`);
        keys.add(step.key);
        if (step.profile.profileId !== step.profileId || step.profile.executorKind !== step.executor) {
          throw new Error(`TEAM_PLAN_PROFILE_BINDING: ${step.key}`);
        }
        if (!Number.isInteger(step.maxAttempts) || step.maxAttempts < 1 || step.maxAttempts > 3) {
          throw new Error(`TEAM_STEP_ATTEMPT_LIMIT: ${step.key}`);
        }
      }
      for (const step of input.steps) {
        if (step.dependsOn.includes(step.key)) throw new Error(`TEAM_PLAN_SELF_DEPENDENCY: ${step.key}`);
        for (const dependency of step.dependsOn) {
          if (!keys.has(dependency)) throw new Error(`TEAM_PLAN_UNKNOWN_DEPENDENCY: ${step.key}->${dependency}`);
        }
      }
      const version = Number((this.db.prepare(
        "SELECT COALESCE(MAX(version),0)+1 AS version FROM team_plans WHERE assignment_id=?",
      ).get(assignment.id) as { version: number }).version);
      const planId = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO team_plans(
        id, schema_version, ticket_id, assignment_id, root_agent_id, mandate_id, version, goal, state,
        repair_round, max_repair_rounds, plan_digest, created_at, updated_at
      ) VALUES (?, '0.1', ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, ?, ?, ?, ?)`)
        .run(planId, task.id, assignment.id, root.id, input.mandateId, version, input.goal,
          input.maxRepairRounds, input.planDigest, now, now);
      input.steps.forEach((step, ordinal) => {
        const state: TeamStepState = step.dependsOn.length === 0 ? "READY" : "WAITING_DEPENDENCY";
        this.db.prepare(`INSERT INTO team_steps(
          id, plan_id, ticket_id, ordinal, step_key, name, goal, executor, profile_id, profile_json,
          step_mode, purpose, required, dependencies_json, acceptance_json, state, attempt, max_attempts,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
          .run(randomUUID(), planId, task.id, ordinal, step.key, step.name, step.goal,
            step.executor, step.profileId, JSON.stringify(step.profile), step.mode, step.purpose,
            step.required ? 1 : 0, JSON.stringify(step.dependsOn), JSON.stringify(step.acceptance),
            state, step.maxAttempts, now, now);
      });
      this.appendEvent(task.id, {
        type: "team_plan_submitted",
        level: "success",
        message: "Persistent TeamPlan submitted by the Pi Lead coordinator.",
        data: {
          planId, version, planDigest: input.planDigest,
          steps: input.steps.map((step) => ({
            key: step.key, executor: step.executor, profileId: step.profileId,
            mode: step.mode, purpose: step.purpose, required: step.required,
          })),
        },
      });
      return this.getTeamPlan(planId);
    });
  }

  getTeamPlan(id: string): TeamPlan {
    const row = this.db.prepare("SELECT * FROM team_plans WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`TeamPlan not found: ${id}`);
    const steps = this.db.prepare("SELECT * FROM team_steps WHERE plan_id=? ORDER BY ordinal").all(id) as unknown as Array<Record<string, unknown>>;
    return this.teamPlanFromRow(row, steps.map((step) => this.teamStepFromRow(step)));
  }

  listTeamPlans(ticketId: string): TeamPlan[] {
    const rows = this.db.prepare("SELECT id FROM team_plans WHERE ticket_id=? ORDER BY version DESC, created_at DESC")
      .all(ticketId) as unknown as Array<{ id: string }>;
    return rows.map((row) => this.getTeamPlan(row.id));
  }

  listActiveTeamPlans(): TeamPlan[] {
    const rows = this.db.prepare("SELECT id FROM team_plans WHERE state='ACTIVE' ORDER BY created_at")
      .all() as unknown as Array<{ id: string }>;
    return rows.map((row) => this.getTeamPlan(row.id));
  }

  getLatestTeamPlan(assignmentId: string): TeamPlan | null {
    const row = this.db.prepare(
      "SELECT id FROM team_plans WHERE assignment_id=? ORDER BY version DESC, created_at DESC LIMIT 1",
    ).get(assignmentId) as { id?: string } | undefined;
    return row?.id ? this.getTeamPlan(row.id) : null;
  }

  getTeamStep(id: string): TeamStep {
    const row = this.db.prepare("SELECT * FROM team_steps WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`TeamStep not found: ${id}`);
    return this.teamStepFromRow(row);
  }

  claimTeamStep(stepId: string, candidateDigest: string | null): TeamStep {
    return this.transaction(() => {
      const step = this.getTeamStep(stepId);
      const plan = this.getTeamPlan(step.planId);
      if (plan.state !== "ACTIVE" && plan.state !== "READY_FOR_FINALIZATION") {
        throw new Error("TEAM_PLAN_NOT_REVISABLE");
      }
      if (step.state !== "READY") throw new Error(`TEAM_STEP_NOT_READY_${step.state}`);
      if (step.attempt >= step.maxAttempts) throw new Error("TEAM_STEP_ATTEMPT_LIMIT");
      if (candidateDigest !== null && !/^[a-f0-9]{64}$/.test(candidateDigest)) {
        throw new Error("TEAM_STEP_CANDIDATE_DIGEST_INVALID");
      }
      this.db.prepare(`UPDATE team_steps SET state='RUNNING', attempt=attempt+1, candidate_digest=?,
        agent_node_id=NULL, result_digest=NULL, error=NULL, updated_at=? WHERE id=? AND state='READY'`)
        .run(candidateDigest, new Date().toISOString(), step.id);
      this.appendEvent(step.ticketId, {
        type: "team_step_claimed",
        message: "TeamStep claimed for a fixed executor/profile attempt.",
        data: { planId: plan.id, stepId: step.id, stepKey: step.key, attempt: step.attempt + 1, candidateDigest },
      });
      return this.getTeamStep(step.id);
    });
  }

  bindTeamStepExecutorRun(input: {
    stepId: string;
    agentNodeId: string;
    inputCandidateDigest: string | null;
  }): ExecutorRun {
    return this.transaction(() => {
      const step = this.getTeamStep(input.stepId);
      const plan = this.getTeamPlan(step.planId);
      const agent = this.getAgentNode(input.agentNodeId);
      if (plan.state !== "ACTIVE" || step.state !== "RUNNING" || step.agentNodeId) throw new Error("TEAM_STEP_NOT_CLAIMABLE");
      if (agent.parentAgentId !== plan.rootAgentId || agent.ticketId !== plan.ticketId ||
          agent.parentAssignmentId !== plan.assignmentId || agent.depth !== 1) {
        throw new Error("TEAM_STEP_AGENT_BINDING");
      }
      if (agent.executor !== step.executor || agent.profileId !== step.profileId ||
          agent.mode !== step.mode || !agent.profile ||
          canonicalJson(agent.profile) !== canonicalJson(step.profile)) {
        throw new Error("TEAM_STEP_EXECUTOR_MISMATCH");
      }
      if (!["STARTING", "RUNNING"].includes(agent.state)) throw new Error("TEAM_STEP_AGENT_NOT_ACTIVE");
      const now = new Date().toISOString();
      const id = randomUUID();
      this.db.prepare(`INSERT INTO executor_runs(
        id, plan_id, step_id, attempt, agent_node_id, executor, profile_id, profile_json, state,
        input_candidate_digest, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?)`)
        .run(id, plan.id, step.id, step.attempt, agent.id, agent.executor, step.profileId,
          JSON.stringify(step.profile), input.inputCandidateDigest, now, now);
      this.db.prepare("UPDATE team_steps SET agent_node_id=?, candidate_digest=?, updated_at=? WHERE id=?")
        .run(agent.id, input.inputCandidateDigest, now, step.id);
      this.appendEvent(step.ticketId, {
        type: "executor_run_started",
        message: `${agent.executor} execution is bound to the TeamStep attempt.`,
        data: {
          planId: plan.id, stepId: step.id, stepKey: step.key, executorRunId: id,
          agentNodeId: agent.id, attempt: step.attempt, executor: agent.executor, profileId: agent.profileId,
        },
      });
      const row = this.db.prepare("SELECT * FROM executor_runs WHERE id=?").get(id) as Record<string, unknown>;
      return this.executorRunFromRow(row);
    });
  }

  releaseTeamStepClaim(stepId: string, attempt: number): void {
    const step = this.getTeamStep(stepId);
    const result = this.db.prepare(`UPDATE team_steps SET state='READY', attempt=attempt-1, candidate_digest=NULL,
      error=NULL, updated_at=? WHERE id=? AND state='RUNNING' AND attempt=? AND agent_node_id IS NULL`)
      .run(new Date().toISOString(), step.id, attempt);
    if (Number(result.changes) !== 1) throw new Error("TEAM_STEP_CLAIM_RELEASE_FAILED");
  }

  completeTeamStep(input: {
    stepId: string;
    agentNodeId: string;
    candidateDigest: string;
    resultDigest: string;
  }): TeamStep {
    return this.transaction(() => {
      const step = this.getTeamStep(input.stepId);
      const plan = this.getTeamPlan(step.planId);
      if (plan.state !== "ACTIVE" || step.state !== "RUNNING" || step.agentNodeId !== input.agentNodeId) {
        throw new Error("TEAM_STEP_COMPLETION_BINDING");
      }
      if (!/^[a-f0-9]{64}$/.test(input.candidateDigest) || !/^[a-f0-9]{64}$/.test(input.resultDigest)) {
        throw new Error("TEAM_STEP_COMPLETION_DIGEST");
      }
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE team_steps SET state='SUCCEEDED', candidate_digest=?, result_digest=?,
        error=NULL, updated_at=? WHERE id=?`)
        .run(input.candidateDigest, input.resultDigest, now, step.id);
      this.db.prepare(`UPDATE executor_runs SET state='SUCCEEDED', output_candidate_digest=?,
        result_digest=?, error=NULL, updated_at=? WHERE step_id=? AND attempt=?`)
        .run(input.candidateDigest, input.resultDigest, now, step.id, step.attempt);
      this.appendEvent(step.ticketId, {
        type: "team_step_succeeded",
        level: "success",
        message: "TeamStep received its bound AgentReport and candidate digest.",
        data: {
          planId: plan.id, stepId: step.id, stepKey: step.key, agentNodeId: input.agentNodeId,
          attempt: step.attempt, candidateDigest: input.candidateDigest, resultDigest: input.resultDigest,
        },
      });
      return this.getTeamStep(step.id);
    });
  }

  failTeamStep(input: { stepId: string; agentNodeId?: string | null; error: string }): TeamStep {
    return this.transaction(() => {
      const step = this.getTeamStep(input.stepId);
      const plan = this.getTeamPlan(step.planId);
      const now = new Date().toISOString();
      const reason = input.error.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 4000);
      this.db.prepare("UPDATE team_steps SET state='FAILED', error=?, updated_at=? WHERE id=?")
        .run(reason, now, step.id);
      if (input.agentNodeId) {
        this.db.prepare(`UPDATE executor_runs SET state='FAILED', error=?, updated_at=?
          WHERE step_id=? AND agent_node_id=? AND state='RUNNING'`)
          .run(reason, now, step.id, input.agentNodeId);
      }
      this.appendEvent(step.ticketId, {
        type: "team_step_failed",
        level: "error",
        message: "TeamStep failed without being converted into delivery evidence.",
        data: {
          planId: plan.id, stepId: step.id, stepKey: step.key,
          agentNodeId: input.agentNodeId ?? null, attempt: step.attempt, error: reason.slice(0, 1000),
        },
      });
      return this.getTeamStep(step.id);
    });
  }

  refreshTeamStepReadiness(planId: string): TeamPlan {
    return this.transaction(() => {
      const plan = this.getTeamPlan(planId);
      if (plan.state !== "ACTIVE") return plan;
      const byKey = new Map(plan.steps.map((step) => [step.key, step]));
      for (const step of plan.steps.filter((candidate) =>
        candidate.state === "PLANNED" || candidate.state === "WAITING_DEPENDENCY")) {
        const dependencies = step.dependsOn.map((key) => byKey.get(key));
        if (dependencies.some((dependency) => !dependency)) {
          this.db.prepare("UPDATE team_steps SET state='FAILED', error='TEAM_STEP_DEPENDENCY_MISSING', updated_at=? WHERE id=?")
            .run(new Date().toISOString(), step.id);
          continue;
        }
        const blocked = dependencies.find((dependency) =>
          dependency && ["FAILED", "CANCELLED", "INTERRUPTED"].includes(dependency.state));
        if (blocked) {
          this.db.prepare(`UPDATE team_steps SET state='FAILED', error=?, updated_at=? WHERE id=?`)
            .run(`UPSTREAM_STEP_FAILED:${blocked.key}`, new Date().toISOString(), step.id);
          continue;
        }
        if (dependencies.every((dependency) => dependency?.state === "SUCCEEDED")) {
          this.db.prepare("UPDATE team_steps SET state='READY', error=NULL, updated_at=? WHERE id=?")
            .run(new Date().toISOString(), step.id);
        }
      }
      return this.getTeamPlan(plan.id);
    });
  }

  setTeamPlanState(planId: string, state: Exclude<TeamPlanState, "ACTIVE">, reason?: string): TeamPlan {
    const plan = this.getTeamPlan(planId);
    this.db.prepare("UPDATE team_plans SET state=?, updated_at=? WHERE id=?").run(state, new Date().toISOString(), plan.id);
    this.appendEvent(plan.ticketId, {
      type: `team_plan_${state.toLowerCase()}`,
      level: state === "SUCCEEDED" ? "success" : state === "FAILED" ? "error" : "warn",
      message: reason?.slice(0, 2000) ?? `TeamPlan transitioned to ${state}.`,
      data: { planId: plan.id, version: plan.version, state },
    });
    return this.getTeamPlan(plan.id);
  }

  resetTeamStepsForRevision(planId: string, targetKey: string): TeamPlan {
    return this.transaction(() => {
      const plan = this.getTeamPlan(planId);
      if (plan.state !== "ACTIVE" && plan.state !== "READY_FOR_FINALIZATION") {
        throw new Error("TEAM_PLAN_NOT_REVISABLE");
      }
      if (plan.repairRound >= plan.maxRepairRounds) throw new Error("TEAM_PLAN_REPAIR_LIMIT");
      const target = plan.steps.find((step) => step.key === targetKey);
      if (!target || target.mode !== "write") throw new Error("TEAM_REVISION_TARGET_NOT_WRITABLE");
      const affected = new Set<string>([target.key]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const step of plan.steps) {
          if (!affected.has(step.key) && step.dependsOn.some((key) => affected.has(key))) {
            affected.add(step.key);
            changed = true;
          }
        }
      }
      const now = new Date().toISOString();
      for (const step of plan.steps) {
        if (!affected.has(step.key)) continue;
        const dependenciesSatisfied = step.dependsOn.every((key) => {
          const dependency = plan.steps.find((candidate) => candidate.key === key);
          return dependency && !affected.has(key) && dependency.state === "SUCCEEDED";
        });
        this.db.prepare(`UPDATE team_steps SET state=?, attempt=0, candidate_digest=NULL, agent_node_id=NULL,
          result_digest=NULL, error=NULL, updated_at=? WHERE id=?`)
          .run(dependenciesSatisfied ? "READY" : "WAITING_DEPENDENCY", now, step.id);
        this.db.prepare(`UPDATE executor_runs SET state=CASE
          WHEN state='RUNNING' THEN 'INTERRUPTED' ELSE state END, updated_at=?
          WHERE step_id=? AND state='RUNNING'`).run(now, step.id);
      }
      this.db.prepare("UPDATE team_plans SET state='ACTIVE', repair_round=repair_round+1, updated_at=? WHERE id=?")
        .run(now, plan.id);
      this.appendEvent(plan.ticketId, {
        type: "team_revision_requested",
        level: "warn",
        message: "Pi Lead requested a bounded revision with downstream evidence invalidation.",
        data: { planId: plan.id, targetStepKey: target.key, affectedSteps: [...affected] },
      });
      return this.getTeamPlan(plan.id);
    });
  }

  listExecutorRuns(planId: string): ExecutorRun[] {
    const rows = this.db.prepare("SELECT * FROM executor_runs WHERE plan_id=? ORDER BY created_at, attempt")
      .all(planId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.executorRunFromRow(row));
  }

  getTeamCompletionState(ticketId: string): TeamCompletionState {
    const task = this.getTask(ticketId);
    if (!task.activeAssignmentId) return { ready: false, planId: null, state: "ABSENT", reason: "No active Assignment." };
    const plan = this.getLatestTeamPlan(task.activeAssignmentId);
    const root = this.getRootAgentNode(task.activeAssignmentId);
    if (!plan) {
      if (root?.role === "coordinator") {
        return { ready: false, planId: null, state: "ABSENT", reason: "The Pi Lead has not submitted a persisted TeamPlan." };
      }
      return { ready: true, planId: null, state: "ABSENT", reason: "Legacy root path has no TeamPlan." };
    }
    if (plan.state !== "SUCCEEDED") {
      return {
        ready: false,
        planId: plan.id,
        state: plan.state,
        reason: `TeamPlan ${plan.version} is ${plan.state}; required steps are not all bound and complete.`,
      };
    }
    if (!plan.steps.filter((step) => step.required).every((step) => step.state === "SUCCEEDED")) {
      return { ready: false, planId: plan.id, state: plan.state, reason: "A required TeamStep is not SUCCEEDED." };
    }
    return { ready: true, planId: plan.id, state: plan.state, reason: "Required TeamSteps are bound and complete." };
  }

  createBackgroundJob(input: {
    id?: string;
    ticketId: string;
    agentNodeId: string;
    assignmentId: string;
    workerSlot: string;
    commandId: string;
    commandDigest: string;
    logPath: string;
    timeoutAt: string;
  }): BackgroundJob {
    return this.transaction(() => {
      const task = this.getTask(input.ticketId);
      const agent = this.getAgentNode(input.agentNodeId);
      const assignment = this.getAssignment(input.assignmentId);
      if (task.state !== "RUNNING" || task.activeAssignmentId !== assignment.id) throw new Error("JOB_PARENT_NOT_ACTIVE");
      if (agent.ticketId !== task.id || agent.parentAssignmentId !== assignment.id || agent.workerSlot !== input.workerSlot) throw new Error("JOB_AGENT_BINDING");
      if (!["STARTING", "RUNNING", "WAITING_CHILD"].includes(agent.state)) throw new Error("JOB_AGENT_TERMINAL");
      if (!input.commandId.trim() || !/^[a-f0-9]{64}$/.test(input.commandDigest)) throw new Error("JOB_COMMAND_BINDING");
      if (!input.logPath.trim()) throw new Error("JOB_LOG_REQUIRED");
      if (!Number.isFinite(Date.parse(input.timeoutAt)) || Date.parse(input.timeoutAt) <= Date.now()) throw new Error("JOB_TIMEOUT_MUST_BE_FUTURE");
      if (this.hasRunningBackgroundJob(input.workerSlot)) throw new Error("JOB_SLOT_BUSY");
      const id = input.id ?? randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO background_jobs(
        id, ticket_id, agent_node_id, assignment_id, worker_slot, command_id, command_digest, state,
        log_path, timeout_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`)
        .run(id, input.ticketId, input.agentNodeId, input.assignmentId, input.workerSlot, input.commandId,
          input.commandDigest, input.logPath, input.timeoutAt, now, now);
      this.appendEvent(task.id, {
        type: "background_job_queued",
        message: "Background Job persisted.",
        data: { jobId: id, agentNodeId: input.agentNodeId, workerSlot: input.workerSlot, commandId: input.commandId },
      });
      return this.getBackgroundJob(id);
    });
  }

  getBackgroundJob(id: string): BackgroundJob {
    const row = this.db.prepare("SELECT * FROM background_jobs WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Background Job not found: ${id}`);
    return this.backgroundJobFromRow(row);
  }

  listBackgroundJobs(ticketId: string, agentNodeId?: string): BackgroundJob[] {
    const rows = agentNodeId
      ? this.db.prepare("SELECT * FROM background_jobs WHERE ticket_id=? AND agent_node_id=? ORDER BY created_at").all(ticketId, agentNodeId)
      : this.db.prepare("SELECT * FROM background_jobs WHERE ticket_id=? ORDER BY created_at").all(ticketId);
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.backgroundJobFromRow(row));
  }

  listActiveBackgroundJobs(ticketId?: string): BackgroundJob[] {
    const rows = ticketId
      ? this.db.prepare("SELECT * FROM background_jobs WHERE ticket_id=? AND state IN ('QUEUED','RUNNING') ORDER BY created_at").all(ticketId)
      : this.db.prepare("SELECT * FROM background_jobs WHERE state IN ('QUEUED','RUNNING') ORDER BY created_at").all();
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.backgroundJobFromRow(row));
  }

  startBackgroundJob(id: string, pid: number, startedAt = new Date().toISOString()): BackgroundJob {
    return this.transaction(() => {
      if (!Number.isInteger(pid) || pid <= 0) throw new Error("JOB_PID_INVALID");
      const job = this.getBackgroundJob(id);
      if (job.state !== "QUEUED") throw new Error(`JOB_START_STATE_${job.state}`);
      const result = this.db.prepare(`UPDATE background_jobs SET state='RUNNING', pid=?, started_at=?, updated_at=?
        WHERE id=? AND state='QUEUED'`).run(pid, startedAt, startedAt, id);
      if (Number(result.changes) !== 1) throw new Error("JOB_START_FENCE");
      this.appendEvent(job.ticketId, { type: "background_job_started", message: "Background Job process started.", data: { jobId: id, pid } });
      return this.getBackgroundJob(id);
    });
  }

  finishBackgroundJob(input: {
    id: string;
    state: Extract<BackgroundJobState, "COMPLETED" | "FAILED" | "TIMED_OUT" | "STOPPED">;
    exitCode: number | null;
    logSha256: string;
    error?: string | null;
    endedAt?: string;
  }): BackgroundJob {
    return this.transaction(() => {
      const job = this.getBackgroundJob(input.id);
      if (!["QUEUED", "RUNNING"].includes(job.state)) throw new Error(`JOB_TERMINAL_${job.state}`);
      if (!/^[a-f0-9]{64}$/.test(input.logSha256)) throw new Error("JOB_LOG_HASH_INVALID");
      if (input.state === "COMPLETED" && input.exitCode !== 0) throw new Error("JOB_COMPLETED_REQUIRES_ZERO_EXIT");
      const endedAt = input.endedAt ?? new Date().toISOString();
      const result = this.db.prepare(`UPDATE background_jobs SET state=?, exit_code=?, log_sha256=?, error=?, ended_at=?, updated_at=?
        WHERE id=? AND state IN ('QUEUED','RUNNING')`)
        .run(input.state, input.exitCode, input.logSha256, input.error ?? null, endedAt, endedAt, input.id);
      if (Number(result.changes) !== 1) throw new Error("JOB_FINISH_FENCE");
      this.appendEvent(job.ticketId, {
        type: "background_job_finished",
        level: input.state === "COMPLETED" ? "success" : input.state === "STOPPED" ? "warn" : "error",
        message: `Background Job finished as ${input.state}.`,
        data: { jobId: input.id, state: input.state, exitCode: input.exitCode, logSha256: input.logSha256 },
      });
      return this.getBackgroundJob(input.id);
    });
  }

  hasRunningBackgroundJob(workerSlot: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM background_jobs WHERE worker_slot=? AND state IN ('QUEUED','RUNNING') LIMIT 1").get(workerSlot));
  }

  private hasActiveAgent(workerSlot: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM agent_nodes
      WHERE worker_slot=? AND state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED') LIMIT 1`).get(workerSlot));
  }

  private isWorkerSlotOccupied(workerSlot: string): boolean {
    return this.hasActiveAssignment(workerSlot) || this.hasActiveAgent(workerSlot) || this.hasRunningBackgroundJob(workerSlot);
  }

  private agentNodeFromRow(row: Record<string, unknown>): AgentNode {
    const mode = String(row.agent_mode) as AgentMode;
    const role = String(row.agent_role ?? "standard") as AgentRole;
    const allowedRoots = JSON.parse(String(row.allowed_roots_json)) as string[];
    const defaults = role === "coordinator" ? coordinatorCapabilities() : standardCapabilities(mode);
    const selfCapabilities = normalizeCapabilities(
      row.self_capabilities_json ? JSON.parse(String(row.self_capabilities_json)) as AgentCapability[] : defaults.selfCapabilities,
    );
    const delegationCapabilities = normalizeCapabilities(
      row.delegation_capabilities_json
        ? JSON.parse(String(row.delegation_capabilities_json)) as AgentCapability[]
        : defaults.delegationCapabilities,
    );
    const capabilityHash = row.capability_hash
      ? String(row.capability_hash)
      : sha256(canonicalJson({ role, mode, allowedRoots, selfCapabilities, delegationCapabilities }));
    return {
      id: String(row.id), ticketId: String(row.ticket_id),
      parentAgentId: row.parent_agent_id ? String(row.parent_agent_id) : null,
      parentAssignmentId: String(row.parent_assignment_id), workerSlot: String(row.worker_slot),
      mode, role,
      executor: String(row.executor ?? "pi") as ExecutorKind,
      profileId: row.profile_id ? String(row.profile_id) : null,
      profile: row.profile_json ? JSON.parse(String(row.profile_json)) as ExecutorProfileSnapshot : null,
      selfCapabilities, delegationCapabilities, capabilityHash,
      depth: Number(row.depth), leaseGeneration: Number(row.lease_generation),
      goal: String(row.goal), state: String(row.state) as AgentNodeState,
      allowedRoots,
      sessionPath: row.session_path ? String(row.session_path) : null,
      sessionCursor: row.session_cursor ? String(row.session_cursor) : null,
      workspacePath: row.workspace_path ? String(row.workspace_path) : null,
      workspaceDigest: row.workspace_digest ? String(row.workspace_digest) : null,
      baselineHead: row.baseline_head ? String(row.baseline_head) : null,
      report: row.report_json ? JSON.parse(String(row.report_json)) as AgentReport : null,
      error: row.error ? String(row.error) : null,
      // NULL for nodes that reached a terminal state before this was recorded; deliberately not back-filled.
      adjudicatedAt: row.adjudicated_at ? String(row.adjudicated_at) : null,
      adjudicationBasis: row.adjudication_basis ? String(row.adjudication_basis) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private teamPlanFromRow(row: Record<string, unknown>, steps: TeamStep[]): TeamPlan {
    return {
      id: String(row.id),
      schemaVersion: String(row.schema_version) as TeamPlan["schemaVersion"],
      ticketId: String(row.ticket_id),
      assignmentId: String(row.assignment_id),
      rootAgentId: String(row.root_agent_id),
      mandateId: String(row.mandate_id),
      version: Number(row.version),
      goal: String(row.goal),
      state: String(row.state) as TeamPlanState,
      repairRound: Number(row.repair_round),
      maxRepairRounds: Number(row.max_repair_rounds),
      planDigest: String(row.plan_digest),
      steps,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private teamStepFromRow(row: Record<string, unknown>): TeamStep {
    return {
      id: String(row.id),
      planId: String(row.plan_id),
      ticketId: String(row.ticket_id),
      ordinal: Number(row.ordinal),
      key: String(row.step_key),
      name: String(row.name),
      goal: String(row.goal),
      executor: String(row.executor) as ExecutorKind,
      profileId: String(row.profile_id),
      profile: JSON.parse(String(row.profile_json)) as ExecutorProfileSnapshot,
      mode: String(row.step_mode) as AgentMode,
      purpose: String(row.purpose) as TeamStepPurpose,
      required: Number(row.required) === 1,
      dependsOn: JSON.parse(String(row.dependencies_json)) as string[],
      acceptance: JSON.parse(String(row.acceptance_json)) as string[],
      state: String(row.state) as TeamStepState,
      attempt: Number(row.attempt),
      maxAttempts: Number(row.max_attempts),
      candidateDigest: row.candidate_digest ? String(row.candidate_digest) : null,
      agentNodeId: row.agent_node_id ? String(row.agent_node_id) : null,
      resultDigest: row.result_digest ? String(row.result_digest) : null,
      error: row.error ? String(row.error) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private executorRunFromRow(row: Record<string, unknown>): ExecutorRun {
    return {
      id: String(row.id),
      planId: String(row.plan_id),
      stepId: String(row.step_id),
      attempt: Number(row.attempt),
      agentNodeId: String(row.agent_node_id),
      executor: String(row.executor) as ExecutorKind,
      profileId: String(row.profile_id),
      profile: JSON.parse(String(row.profile_json)) as ExecutorProfileSnapshot,
      state: String(row.state) as TeamStepState,
      inputCandidateDigest: row.input_candidate_digest ? String(row.input_candidate_digest) : null,
      outputCandidateDigest: row.output_candidate_digest ? String(row.output_candidate_digest) : null,
      resultDigest: row.result_digest ? String(row.result_digest) : null,
      error: row.error ? String(row.error) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private backgroundJobFromRow(row: Record<string, unknown>): BackgroundJob {
    return {
      id: String(row.id), ticketId: String(row.ticket_id), agentNodeId: String(row.agent_node_id),
      assignmentId: String(row.assignment_id), workerSlot: String(row.worker_slot), commandId: String(row.command_id),
      commandDigest: String(row.command_digest), state: String(row.state) as BackgroundJobState,
      pid: row.pid === null ? null : Number(row.pid), logPath: String(row.log_path),
      logSha256: row.log_sha256 ? String(row.log_sha256) : null, timeoutAt: String(row.timeout_at),
      startedAt: row.started_at ? String(row.started_at) : null, endedAt: row.ended_at ? String(row.ended_at) : null,
      exitCode: row.exit_code === null ? null : Number(row.exit_code), error: row.error ? String(row.error) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }
  revokeMandate(ticketId: string): void {
    this.db.prepare("UPDATE mandates SET revoked_at=? WHERE ticket_id=? AND revoked_at IS NULL").run(new Date().toISOString(), ticketId);
  }
  getUsage(ticketId: string): BudgetUsage {
    const now = new Date().toISOString();
    const segments = this.db.prepare("SELECT started_at, heartbeat_at, ended_at FROM budget_segments WHERE ticket_id=?").all(ticketId) as unknown as Array<{ started_at: string; heartbeat_at: string; ended_at: string | null }>;
    const activeMs = segments.reduce((sum, segment) => {
      const end = segment.ended_at ?? segment.heartbeat_at ?? now;
      return sum + Math.max(0, Date.parse(end) - Date.parse(segment.started_at));
    }, 0);
    const usage = this.db.prepare(`SELECT COALESCE(SUM(input),0) input, COALESCE(SUM(output),0) output,
      COALESCE(SUM(cache_read),0) cacheRead, COALESCE(SUM(cache_write),0) cacheWrite, COALESCE(SUM(total),0) total
      FROM usage_records WHERE ticket_id=?`).get(ticketId) as { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    const repair = this.db.prepare("SELECT COALESCE(MAX(round),0) AS rounds FROM repair_attempts WHERE ticket_id=?").get(ticketId) as { rounds: number };
    return { activeMs, repairRounds: Number(repair.rounds), tokens: { input: Number(usage.input), output: Number(usage.output), cacheRead: Number(usage.cacheRead), cacheWrite: Number(usage.cacheWrite), total: Number(usage.total) } };
  }

  recordRepairAttempt(input: Omit<RepairAttempt, "id" | "round" | "createdAt">): RepairAttempt {
    return this.transaction(() => {
      const round = Number((this.db.prepare("SELECT COUNT(*) AS count FROM repair_attempts WHERE ticket_id=?").get(input.ticketId) as { count: number }).count);
      const attempt: RepairAttempt = { ...input, id: randomUUID(), round, createdAt: new Date().toISOString() };
      this.db.prepare(`INSERT INTO repair_attempts(id, ticket_id, assignment_id, round, final_head, failure_signature, progress_digest, failure_summary, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(attempt.id, attempt.ticketId, attempt.assignmentId, attempt.round, attempt.finalHead, attempt.failureSignature, attempt.progressDigest, attempt.failureSummary, attempt.createdAt);
      return attempt;
    });
  }

  listRepairAttempts(ticketId: string): RepairAttempt[] {
    const rows = this.db.prepare("SELECT * FROM repair_attempts WHERE ticket_id=? ORDER BY round").all(ticketId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id), ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id), round: Number(row.round),
      finalHead: String(row.final_head), failureSignature: String(row.failure_signature), progressDigest: String(row.progress_digest),
      failureSummary: String(row.failure_summary), createdAt: String(row.created_at),
    }));
  }

  getLatestRepairAttempt(ticketId: string): RepairAttempt | null {
    return this.listRepairAttempts(ticketId).at(-1) ?? null;
  }
  openBudgetSegment(ticketId: string, assignmentId: string): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO budget_segments(id, ticket_id, assignment_id, started_at, heartbeat_at) VALUES (?, ?, ?, ?, ?)").run(id, ticketId, assignmentId, now, now);
    return id;
  }
  heartbeatBudgetSegment(id: string, at = new Date()): void {
    this.db.prepare("UPDATE budget_segments SET heartbeat_at=? WHERE id=? AND ended_at IS NULL").run(at.toISOString(), id);
  }
  closeBudgetSegment(id: string, reason: string, at = new Date()): void {
    this.db.prepare("UPDATE budget_segments SET ended_at=?, heartbeat_at=?, end_reason=? WHERE id=? AND ended_at IS NULL").run(at.toISOString(), at.toISOString(), reason, id);
  }
  recordUsage(record: UsageRecord): void {
    const existing = this.db.prepare(`SELECT mandate_id, assignment_id, agent_node_id, input, output,
      cache_read, cache_write, total, simulated FROM usage_records
      WHERE role=? AND ticket_id=? AND request_id=? AND attempt=?`)
      .get(record.role, record.ticketId, record.requestId, record.attempt) as Record<string, unknown> | undefined;
    if (existing) {
      const matches =
        (existing.mandate_id ? String(existing.mandate_id) : null) === record.mandateId &&
        (existing.assignment_id ? String(existing.assignment_id) : null) === record.assignmentId &&
        (existing.agent_node_id ? String(existing.agent_node_id) : null) === (record.agentNodeId ?? null) &&
        Number(existing.input) === record.input &&
        Number(existing.output) === record.output &&
        Number(existing.cache_read) === record.cacheRead &&
        Number(existing.cache_write) === record.cacheWrite &&
        Number(existing.total) === record.total &&
        (Number(existing.simulated) === 1) === record.simulated;
      if (!matches) throw new Error("USAGE_REQUEST_CONFLICT");
      return;
    }
    this.db.prepare(`INSERT INTO usage_records(role, ticket_id, mandate_id, assignment_id, agent_node_id, request_id, attempt, input, output, cache_read, cache_write, total, simulated, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.role, record.ticketId, record.mandateId, record.assignmentId, record.agentNodeId ?? null, record.requestId, record.attempt, record.input, record.output, record.cacheRead, record.cacheWrite, record.total, record.simulated ? 1 : 0, record.createdAt);
  }
  listUsage(ticketId: string): UsageRecord[] {
    const rows = this.db.prepare("SELECT * FROM usage_records WHERE ticket_id=? ORDER BY id").all(ticketId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      role: String(row.role) as UsageRecord["role"], ticketId: String(row.ticket_id),
      mandateId: row.mandate_id ? String(row.mandate_id) : null,
      assignmentId: row.assignment_id ? String(row.assignment_id) : null,
      agentNodeId: row.agent_node_id ? String(row.agent_node_id) : null,
      requestId: String(row.request_id), attempt: Number(row.attempt), input: Number(row.input), output: Number(row.output),
      cacheRead: Number(row.cache_read), cacheWrite: Number(row.cache_write), total: Number(row.total),
      simulated: Number(row.simulated) === 1, createdAt: String(row.created_at),
    }));
  }
  /**
   * Everything the ledger already knows about *why* a Ticket is where it is, in one read.
   *
   * The pieces existed already - the source event that opened it, the mandate history with its revocations, the
   * parent chain above it, the event timeline, and the settled usage - but they were spread over five queries and
   * no single entry point in the API, so answering "how did we get here" meant a person running SQL by hand. This aggregates
   * and writes nothing.
   *
   * The chain walk is capped so a malformed link graph cannot spin forever, and the cap is reported rather than
   * silently truncating the answer.
   */
  getWhyTrace(ticketId: string, maxChainHops = 20): {
    ticketId: string;
    sourceEvent: SourceEvent | null;
    sourceEventError: string | null;
    mandates: Array<{ id: string; contractHash: string; approvalHash: string; revokedAt: string | null; createdAt: string }>;
    chain: Array<{ ticketId: string; parentTicketId: string }>;
    chainTruncated: boolean;
    events: TaskEvent[];
    usage: UsageRecord[];
  } {
    let sourceEvent: SourceEvent | null = null;
    let sourceEventError: string | null = null;
    try {
      sourceEvent = this.getSourceEvent(ticketId);
    } catch (error) {
      // A Ticket without a bound source event is normal for locally submitted work, so it is reported as absent
      // rather than failing the whole trace.
      sourceEventError = error instanceof Error ? error.message : String(error);
    }
    const mandates = (this.db.prepare(
      "SELECT id, contract_hash AS contractHash, approval_hash AS approvalHash, revoked_at AS revokedAt, created_at AS createdAt FROM mandates WHERE ticket_id=? ORDER BY created_at",
    ).all(ticketId) as unknown as Array<{ id: string; contractHash: string; approvalHash: string; revokedAt: string | null; createdAt: string }>);
    const chain: Array<{ ticketId: string; parentTicketId: string }> = [];
    let cursor = ticketId;
    let chainTruncated = false;
    for (let hop = 0; hop < maxChainHops; hop += 1) {
      const link = this.db.prepare("SELECT parent_ticket_id AS parentTicketId FROM follow_up_links WHERE follow_up_ticket_id=?").get(cursor) as
        { parentTicketId: string } | undefined;
      if (!link) break;
      if (chain.some((entry) => entry.parentTicketId === link.parentTicketId)) {
        chainTruncated = true;
        break;
      }
      chain.push({ ticketId: cursor, parentTicketId: link.parentTicketId });
      cursor = link.parentTicketId;
      if (hop === maxChainHops - 1) chainTruncated = true;
    }
    return {
      ticketId,
      sourceEvent,
      sourceEventError,
      mandates,
      chain,
      chainTruncated,
      events: this.listEvents(ticketId),
      usage: this.listUsage(ticketId),
    };
  }

  reserveUsage(input: { ticketId: string; mandateId: string | null; role: UsageRecord["role"]; amount: number }): string {
    // The refusal detail is collected here and written after the transaction unwinds. Writing it inside was a
    // trap worth naming: the throw rolls the transaction back, so the event that was supposed to explain the
    // refusal disappeared with it, and the ledger would have shown a Ticket exhausted with no recorded reason.
    let refusal: { detail: Record<string, unknown>; message: string } | null = null;
    try {
      return this.transaction(() => {
      if (!Number.isInteger(input.amount) || input.amount <= 0) throw new Error("Usage reservation must be positive.");
      const scope = input.mandateId ? "mandate_id=?" : "ticket_id=? AND mandate_id IS NULL";
      const scopeValue = input.mandateId ?? input.ticketId;
      const totals = this.db.prepare(`SELECT
        (SELECT COALESCE(SUM(total),0) FROM usage_records WHERE ${scope}) +
        (SELECT COALESCE(SUM(amount),0) FROM usage_reservations WHERE ${scope}) AS total,
        (SELECT COALESCE(SUM(total),0) FROM usage_records WHERE ${scope} AND role=?) +
        (SELECT COALESCE(SUM(amount),0) FROM usage_reservations WHERE ${scope} AND role=?) AS roleTotal`)
        .get(scopeValue, scopeValue, scopeValue, input.role, scopeValue, input.role) as { total: number; roleTotal: number };
      const decision = reserveTokenDecision(
        { total: Number(totals.total), roleTotal: Number(totals.roleTotal), amount: input.amount },
        input.role,
      );
      if (!decision.admit) {
        // The refusal used to collapse to one bare code, which let the caller write "would exceed the approved
        // Mandate" even when the Mandate had 88,000 tokens of headroom and it was a per-role ceiling that refused.
        // Same admit/refuse behaviour, but the reason and the numbers behind it are carried out of the fence
        // instead of being reconstructed downstream. The code stays a prefix so every existing assertion on
        // TOKEN_BUDGET_EXHAUSTED keeps biting.
        const message = describeTokenRefusal(input.role, input.amount, Number(totals.total), Number(totals.roleTotal), decision);
        const reservedNow = Number((this.db.prepare(
          `SELECT COALESCE(SUM(amount),0) t FROM usage_reservations WHERE ${scope}`).get(scopeValue) as { t: number }).t);
        const roleSettled = Number((this.db.prepare(
          `SELECT COALESCE(SUM(total),0) t FROM usage_records WHERE ${scope} AND role=?`).get(scopeValue, input.role) as { t: number }).t);
        const roleReserved = Number((this.db.prepare(
          `SELECT COALESCE(SUM(amount),0) t FROM usage_reservations WHERE ${scope} AND role=?`).get(scopeValue, input.role) as { t: number }).t);
        const outstandingRows = this.db.prepare(
          `SELECT id, role, amount, created_at FROM usage_reservations WHERE ${scope} AND role=? ORDER BY created_at, id`,
        ).all(scopeValue, input.role) as Array<{ id: string; amount: number; created_at: string }>;
        refusal = {
          message,
          detail: {
            role: input.role, reason: decision.reason, amount: input.amount,
            total: Number(totals.total), roleTotal: Number(totals.roleTotal), ceiling: decision.ceiling,
            mandateId: input.mandateId ?? null,
            // The part that made the 13a190f refusal unreproducible: settled and outstanding were collapsed into
            // one total, so a reader could not see the reservations that existed at the instant of refusal.
            settled: Number(totals.total) - reservedNow,
            reserved: reservedNow,
            roleSettled, roleReserved,
            outstandingAtRefusal: outstandingRows.map((row) => ({
              id: row.id, amount: Number(row.amount), createdAt: row.created_at,
            })),
            arithmetic: `${roleSettled} settled + ${roleReserved} outstanding + ${input.amount} asked = `
              + `${roleSettled + roleReserved + input.amount} against ceiling ${decision.ceiling}`,
          },
        };
        throw new Error(message);
      }
      const id = randomUUID();
      this.db.prepare("INSERT INTO usage_reservations(id, ticket_id, mandate_id, role, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, input.ticketId, input.mandateId, input.role, input.amount, new Date().toISOString());
      return id;
      });
    } catch (error) {
      // The transaction has already unwound by the time this runs, which is the point: the explanation survives
      // the rollback that erases everything else the refused attempt touched.
      if (refusal === null) throw error;
      const recorded = refusal as { detail: Record<string, unknown>; message: string };
      this.appendBudgetJournal(REFUSAL_JOURNAL_KEY, {
        kind: "refusal",
        at: new Date().toISOString(),
        fence: "task_role_or_mandate",
        ticketId: input.ticketId,
        ...recorded.detail,
        reproducibleFromRecord: true,
      }, REFUSAL_JOURNAL_LIMIT);
      this.appendEvent(input.ticketId, {
        type: "token_reservation_refused",
        level: "warn",
        message: `Reservation of ${String(recorded.detail.amount)} tokens for ${String(recorded.detail.role)} refused: ${String(recorded.detail.reason)} against ceiling ${String(recorded.detail.ceiling)}.`,
        data: recorded.detail,
      });
      throw error;
    }
  }
  settleUsageReservation(id: string, record: UsageRecord | null): void {
    this.transaction(() => {
      const reservation = this.db.prepare("SELECT ticket_id, amount, role FROM usage_reservations WHERE id=?").get(id) as
        { ticket_id: string; amount: number; role: string } | undefined;
      if (!reservation) return;
      this.db.prepare("DELETE FROM usage_reservations WHERE id=?").run(id);
      if (record) this.recordUsage(record);
      else this.updateTask(reservation.ticket_id, { state: "BUDGET_UNMETERED", failureReason: "Trusted model usage was missing or invalid." });
      if (record) {
        // The actual spend is recorded in full and first. An overshoot is never netted off, hidden or
        // clamped: the money is spent and the ledger has to show it. What the fence can honestly promise is
        // that after a breach the *next* request is refused, not that this call stayed inside its estimate.
        const reserved = Number(reservation.amount);
        if (Number.isFinite(reserved) && record.total > reserved) {
          this.appendEvent(record.ticketId, {
            type: "usage_overshoot",
            level: "warn",
            message: `Recorded usage exceeded the reservation by ${record.total - reserved} tokens; the reservation is advisory and the spend is booked in full.`,
            data: { reserved, actual: record.total, delta: record.total - reserved, role: record.role },
          });
        }
        this.enforceTokenFence(record.ticketId, record.role, record.mandateId);
      }
    });
  }

  assertBudgetFence(
    ticketId: string,
    role: UsageRecord["role"],
    mandateId: string | null,
    assignmentId: string | null,
    leaseGeneration: number | null,
  ): void {
    const outcome: { error: Error | null } = { error: null };
    this.transaction(() => {
      const allowedStates: Record<UsageRecord["role"], TicketState[]> = {
        Router: ["DRAFT", "NEEDS_CLARIFICATION", "AWAITING_CONFIRMATION"],
        Worker: ["RUNNING"],
        Reviewer: ["REVIEWING"],
      };
      const task = this.assertTaskLease(ticketId, role, mandateId, assignmentId, leaseGeneration, allowedStates[role]);
      if (role === "Worker" && task.contract && task.usage.activeMs >= task.contract.budget.activeMinutes * 60_000) {
        this.closeActiveBudgetSegments(ticketId, "active_time_exhausted");
        this.updateTask(ticketId, { state: "BUDGET_EXHAUSTED", failureReason: "Approved active-time budget exhausted." });
        outcome.error = new Error("ACTIVE_TIME_BUDGET_EXHAUSTED");
        return;
      }
      outcome.error = this.enforceTokenFence(ticketId, role, mandateId);
    });
    if (outcome.error) throw outcome.error;
  }

  assertTaskLease(
    ticketId: string,
    role: UsageRecord["role"],
    mandateId: string | null,
    assignmentId: string | null,
    leaseGeneration: number | null,
    allowedStates: readonly TicketState[],
  ): TicketDetail {
    const task = this.getTask(ticketId);
    if (!allowedStates.includes(task.state)) throw new Error(`BUDGET_FENCE_STATE_${task.state}`);
    if (role !== "Router") {
      if (!mandateId || task.mandate?.mandateId !== mandateId || task.approvalHash !== task.mandate.approvalHash) throw new Error("BUDGET_FENCE_MANDATE");
      if (!assignmentId || task.activeAssignmentId !== assignmentId) throw new Error("BUDGET_FENCE_ASSIGNMENT");
      if (leaseGeneration === null || !Number.isInteger(leaseGeneration) || leaseGeneration < 1) throw new Error("BUDGET_FENCE_LEASE");
      const assignment = this.getAssignment(assignmentId);
      if (assignment.ticketId !== ticketId || assignment.leaseGeneration !== leaseGeneration) throw new Error("BUDGET_FENCE_LEASE_GENERATION");
    }
    return task;
  }

  assertAgentLease(
    ticketId: string,
    agentNodeId: string,
    assignmentId: string | null,
    leaseGeneration: number | null,
  ): AgentNode {
    const agent = this.getAgentNode(agentNodeId);
    if (agent.ticketId !== ticketId || agent.parentAssignmentId !== assignmentId ||
        agent.leaseGeneration !== leaseGeneration) {
      throw new Error("BUDGET_FENCE_AGENT_BINDING");
    }
    if (!["STARTING", "RUNNING", "WAITING_CHILD"].includes(agent.state)) {
      throw new Error(`BUDGET_FENCE_AGENT_STATE_${agent.state}`);
    }
    return agent;
  }

  assertRecoveryBudget(ticketId: string): void {
    const outcome: { error: Error | null } = { error: null };
    this.transaction(() => {
      const task = this.getTask(ticketId);
      if (!task.contract || !task.mandate) throw new Error("Recovery requires a persisted TaskContract and Mandate.");
      if (task.usage.activeMs >= task.contract.budget.activeMinutes * 60_000) {
        this.updateTask(ticketId, { state: "BUDGET_EXHAUSTED", failureReason: "Approved active-time budget is already exhausted." });
        outcome.error = new Error("ACTIVE_TIME_BUDGET_EXHAUSTED");
        return;
      }
      outcome.error = this.enforceTokenFence(ticketId, "Worker", task.mandate.mandateId);
    });
    if (outcome.error) throw outcome.error;
  }

  private enforceTokenFence(ticketId: string, role: UsageRecord["role"], mandateId: string | null): Error | null {
    const scope = mandateId ? "mandate_id=?" : "ticket_id=? AND mandate_id IS NULL";
    const scopeValue = mandateId ?? ticketId;
    const totals = this.db.prepare(`SELECT
      (SELECT COALESCE(SUM(total),0) FROM usage_records WHERE ${scope}) +
      (SELECT COALESCE(SUM(amount),0) FROM usage_reservations WHERE ${scope}) AS total,
      (SELECT COALESCE(SUM(total),0) FROM usage_records WHERE ${scope} AND role=?) +
      (SELECT COALESCE(SUM(amount),0) FROM usage_reservations WHERE ${scope} AND role=?) AS roleTotal`)
      .get(scopeValue, scopeValue, scopeValue, role, scopeValue, role) as { total: number; roleTotal: number };
    const decision = settleTokenDecision({ total: Number(totals.total), roleTotal: Number(totals.roleTotal) }, role);
    if (!decision.admit) {
      this.closeActiveBudgetSegments(ticketId, "token_budget_exhausted");
      // Named by which ceiling it hit, because the two cases call for different responses: a role ceiling is a
      // pricing-shape question, the aggregate is a spend question, and "a new Mandate is required" was only true
      // of one of them.
      const failureReason = decision.reason === "ROLE_CEILING"
        ? `Approved ${role} token ceiling of ${decision.ceiling} exhausted; the aggregate Mandate budget may still have room.`
        : `Approved token budget exhausted; a new Mandate is required. (reason=${decision.reason}, ceiling=${decision.ceiling})`;
      this.updateTask(ticketId, { state: "BUDGET_EXHAUSTED", failureReason });
      return new Error(describeTokenRefusal(role, null, Number(totals.total), Number(totals.roleTotal), decision));
    }
    return null;
  }
  releaseUsageReservation(id: string): void {
    this.db.prepare("DELETE FROM usage_reservations WHERE id=?").run(id);
  }
  createPendingAction(action: PendingAction): void {
    this.transaction(() => {
      // agentNodeId and workerSlot became mandatory with multi-agent execution. A
      // caller that still omits them used to surface as an opaque node:sqlite
      // "cannot be bound to SQLite parameter 4" failure, so state the contract.
      if (!("agentNodeId" in action) || action.agentNodeId === undefined
        || !("workerSlot" in action) || action.workerSlot === undefined) {
        throw new Error("A PendingAction requires explicit agentNodeId and workerSlot values (use null when unset).");
      }
      const existing = this.db.prepare("SELECT ticket_id, assignment_id, agent_node_id, worker_slot, lease_generation, approval_hash, input_digest FROM pending_actions WHERE id=?").get(action.id) as Record<string, unknown> | undefined;
      if (existing) {
        const matches = existing.ticket_id === action.ticketId && existing.assignment_id === action.assignmentId &&
          (existing.agent_node_id ? String(existing.agent_node_id) : null) === action.agentNodeId &&
          (existing.worker_slot ? String(existing.worker_slot) : null) === action.workerSlot &&
          Number(existing.lease_generation) === action.leaseGeneration && existing.approval_hash === action.approvalHash && existing.input_digest === action.inputDigest;
        if (!matches) throw new Error("PendingAction ID replay has different immutable inputs.");
        return;
      }
      this.db.prepare(`INSERT INTO pending_actions(id, ticket_id, assignment_id, agent_node_id, worker_slot, lease_generation, approval_hash, input_digest, tool_name, reason, summary, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`).run(action.id, action.ticketId, action.assignmentId, action.agentNodeId, action.workerSlot, action.leaseGeneration, action.approvalHash, action.inputDigest, action.toolName, action.reason, action.summary, action.createdAt);
      this.closeActiveBudgetSegments(action.ticketId, "waiting_for_human");
      this.updateTask(action.ticketId, { state: "WAITING_USER" });
      this.updateAssignment(action.assignmentId, { state: "WAITING_USER" });
      this.appendEvent(action.ticketId, { type: "pending_action", level: "warn", message: action.reason, data: { actionId: action.id, inputDigest: action.inputDigest, agentNodeId: action.agentNodeId, workerSlot: action.workerSlot } });
    });
  }

  listPendingActions(ticketId?: string): PendingAction[] {
    const rows = ticketId
      ? this.db.prepare("SELECT * FROM pending_actions WHERE ticket_id=? ORDER BY created_at").all(ticketId)
      : this.db.prepare("SELECT * FROM pending_actions ORDER BY created_at").all();
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id), ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id),
      agentNodeId: row.agent_node_id ? String(row.agent_node_id) : null,
      workerSlot: row.worker_slot ? String(row.worker_slot) : null,
      leaseGeneration: Number(row.lease_generation), approvalHash: String(row.approval_hash), inputDigest: String(row.input_digest),
      toolName: String(row.tool_name), reason: String(row.reason), summary: String(row.summary),
      state: String(row.state) as PendingAction["state"],
      decisionOperationId: row.decision_operation_id ? String(row.decision_operation_id) : null,
      decisionRemember: Number(row.decision_remember ?? 0) === 1,
      decidedBy: row.decided_by ? String(row.decided_by) : null,
      decidedAt: row.decided_at ? String(row.decided_at) : null,
      createdAt: String(row.created_at),
    }));
  }

  getPendingAction(id: string): PendingAction {
    const action = this.listPendingActions().find((candidate) => candidate.id === id);
    if (!action) throw new Error(`PendingAction not found: ${id}`);
    return action;
  }
  decidePendingAction(input: {
    actionId: string; ticketId: string; assignmentId: string; agentNodeId: string | null;
    workerSlot: string | null; leaseGeneration: number; approvalHash: string; inputDigest: string;
    decision: "APPROVED" | "DENIED"; actor: string; decisionOperationId: string; remember: boolean;
  }): boolean {
    return this.transaction(() => {
      // Mirrors createPendingAction: a caller predating the multi-agent fields must
      // fail with a contract message, not an opaque SQLite binding error.
      if (!("agentNodeId" in input) || input.agentNodeId === undefined
        || !("workerSlot" in input) || input.workerSlot === undefined) {
        throw new Error("A PendingAction decision requires explicit agentNodeId and workerSlot values (use null when unset).");
      }
      const result = this.db.prepare(`UPDATE pending_actions
        SET state=?, decided_by=?, decided_at=?, decision_operation_id=?, decision_remember=?
        WHERE id=? AND ticket_id=? AND assignment_id=? AND agent_node_id IS ? AND worker_slot IS ? AND lease_generation=? AND approval_hash=? AND input_digest=? AND state='PENDING'`)
        .run(
          input.decision, input.actor, new Date().toISOString(),
          input.decisionOperationId, input.remember ? 1 : 0,
          input.actionId, input.ticketId, input.assignmentId, input.agentNodeId,
          input.workerSlot, input.leaseGeneration, input.approvalHash, input.inputDigest,
        );
      const changed = Number(result.changes) === 1;
      // P0-020: the decision and the participation event commit together; a rejected or replayed
      // decision writes nothing new.
      if (changed) {
        this.recordParticipation({
          ticketId: input.ticketId, actor: input.actor, kind: "participated",
          sourceId: `pending-action:${input.actionId}:${input.decisionOperationId}`,
          payload: { decision: input.decision, remember: input.remember, actionId: input.actionId },
        });
      }
      return changed;
    });
  }
  /**
   * The human exit from the chain fuse: set a Ticket's follow-up depth back to zero so it may raise another
   * generation. Recorded as an event with the actor and the value it replaces, because "who unblocked this
   * chain" is exactly the question an audit log exists to answer, and the same principal rule as approvals
   * applies - an agent cannot reset its own leash.
   */
  resetChainHops(ticketId: string, actor: string): { previous: number; reset: boolean } {
    assertHumanApprovalPrincipal(actor, "chain-hop reset");
    return this.transaction(() => {
      const task = this.getTask(ticketId);
      const previous = task.chainHops;
      this.db.prepare("UPDATE tasks SET chain_hops=0, updated_at=? WHERE id=?").run(new Date().toISOString(), ticketId);
      this.appendEvent(ticketId, {
        type: "chain_hops_reset",
        level: "warn",
        message: `Follow-up chain depth reset from ${previous} to 0 by ${actor}.`,
        data: { actor, previous, limit: CHAIN_HOP_LIMIT },
      });
      return { previous, reset: true };
    });
  }
  consumePendingAction(actionId: string): void {
    // Finalization is idempotent: a retry after a successful Worker ACK may
    // observe CONSUMED and must not fail while completing local state.
    this.db.prepare("UPDATE pending_actions SET state='CONSUMED' WHERE id=? AND state IN ('APPROVED','CONSUMED')").run(actionId);
  }
  markPendingActionUnknown(actionId: string): void {
    this.db.prepare("UPDATE pending_actions SET state='UNKNOWN' WHERE id=? AND state IN ('PENDING','APPROVED')").run(actionId);
  }
  resumeFromPendingAction(action: PendingAction): void {
    this.transaction(() => {
      const segmentId = this.openBudgetSegment(action.ticketId, action.assignmentId);
      this.updateTask(action.ticketId, { state: "RUNNING", failureReason: null });
      this.updateAssignment(action.assignmentId, { state: "RUNNING" });
      this.appendEvent(action.ticketId, { type: "pending_action_answered", message: "One-time action answer dispatched.", data: { actionId: action.id, segmentId } });
    });
  }
  closeActiveBudgetSegments(ticketId: string, reason: string): void {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE budget_segments SET ended_at=?, heartbeat_at=?, end_reason=? WHERE ticket_id=? AND ended_at IS NULL")
      .run(now, now, reason, ticketId);
  }
  heartbeatAssignment(assignmentId: string): void {
    this.db.prepare("UPDATE budget_segments SET heartbeat_at=? WHERE assignment_id=? AND ended_at IS NULL").run(new Date().toISOString(), assignmentId);
  }

  beginOperation(input: { id: string; kind: ControlOperation["kind"]; ticketId: string; assignmentId: string | null; leaseGeneration: number | null }): ControlOperation {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM control_operations WHERE id=?").get(input.id) as Record<string, unknown> | undefined;
      if (existing) {
        if (existing.kind !== input.kind || existing.ticket_id !== input.ticketId || existing.assignment_id !== input.assignmentId || existing.lease_generation !== input.leaseGeneration) {
          throw new Error("Operation ID replay has different inputs.");
        }
        return this.operationFromRow(existing);
      }
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO control_operations(id, kind, ticket_id, assignment_id, lease_generation, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`).run(input.id, input.kind, input.ticketId, input.assignmentId, input.leaseGeneration, now, now);
      return this.getOperation(input.id);
    });
  }
  markOperation(id: string, state: ControlOperationState, response?: unknown): void {
    this.db.prepare("UPDATE control_operations SET state=?, response_json=?, updated_at=? WHERE id=?")
      .run(state, response === undefined ? null : JSON.stringify(response), new Date().toISOString(), id);
  }
  claimOperationDispatch(id: string): boolean {
    const result = this.db.prepare(`
      UPDATE control_operations
      SET state='DISPATCHED', response_json=NULL, updated_at=?
      WHERE id=? AND state IN ('PENDING','FAILED')
    `).run(new Date().toISOString(), id);
    return Number(result.changes) === 1;
  }
  getOperation(id: string): ControlOperation {
    const row = this.db.prepare("SELECT * FROM control_operations WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Operation not found: ${id}`);
    return this.operationFromRow(row);
  }
  private operationFromRow(row: Record<string, unknown>): ControlOperation {
    return {
      id: String(row.id), kind: String(row.kind) as ControlOperation["kind"], ticketId: String(row.ticket_id),
      assignmentId: row.assignment_id ? String(row.assignment_id) : null,
      leaseGeneration: row.lease_generation === null ? null : Number(row.lease_generation),
      state: String(row.state) as ControlOperationState, responseJson: row.response_json ? String(row.response_json) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  getFeatureFlags(): FeatureFlags {
    const rows = this.db.prepare("SELECT name, enabled FROM feature_flags ORDER BY name").all() as unknown as Array<{ name: string; enabled: number }>;
    const result: FeatureFlags = {
      persistentRouter: false, mailbox: false, outboxSkeleton: false, dynamicSubagents: false,
      multiWorker: false, heterogeneousExecutors: false, codexExecutor: false, claudeExecutor: false,
      opencodeExecutor: false, teamOrchestrator: false, externalSources: false, hindsight: false,
      watchdog: false, remoteDaemon: false, assistant: false, assistantOrchestrator: false,
    };
    for (const row of rows) {
      if (row.name in result) result[row.name as keyof FeatureFlags] = Number(row.enabled) === 1;
    }
    return result;
  }

  setFeatureFlag(name: keyof FeatureFlags, enabled: boolean): void {
    const result = this.db.prepare("UPDATE feature_flags SET enabled=?, updated_at=? WHERE name=?")
      .run(enabled ? 1 : 0, new Date().toISOString(), name);
    if (Number(result.changes) !== 1) throw new Error(`Unknown feature flag: ${name}`);
  }

  private assertExecutorEnabled(executor: ExecutorKind): void {
    if (executor === "pi") return;
    const flags = this.getFeatureFlags();
    if (!flags.heterogeneousExecutors) throw new Error("Heterogeneous executors are disabled by the current Feature Flag.");
    if (executor === "codex" && !flags.codexExecutor) throw new Error("Codex executor is disabled by the current Feature Flag.");
    if (executor === "claude" && !flags.claudeExecutor) throw new Error("Claude executor is disabled by the current Feature Flag.");
    if (executor === "opencode" && !flags.opencodeExecutor) throw new Error("OpenCode executor is disabled by the current Feature Flag.");
  }

  listThreads(limit = 200): Thread[] {
    const rows = this.db.prepare("SELECT * FROM threads ORDER BY updated_at DESC LIMIT ?").all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id), sourceKind: String(row.source_kind) as Thread["sourceKind"],
      sourceInstanceId: String(row.source_instance_id), externalKey: String(row.external_key),
      projectId: String(row.project_id), ticketId: String(row.ticket_id), title: String(row.title),
      state: String(row.state) as Thread["state"],
      metadata: JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }));
  }

  getThread(id: string): Thread {
    const row = this.db.prepare("SELECT * FROM threads WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Thread not found: ${id}`);
    return {
      id: String(row.id), sourceKind: String(row.source_kind) as Thread["sourceKind"],
      sourceInstanceId: String(row.source_instance_id), externalKey: String(row.external_key),
      projectId: String(row.project_id), ticketId: String(row.ticket_id), title: String(row.title),
      state: String(row.state) as Thread["state"],
      metadata: JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  getThreadByTicket(ticketId: string): Thread {
    const row = this.db.prepare("SELECT id FROM threads WHERE ticket_id=? ORDER BY created_at LIMIT 1").get(ticketId) as { id: string } | undefined;
    if (!row) throw new Error(`Thread not found for Ticket: ${ticketId}`);
    return this.getThread(row.id);
  }

  /** The Thread a Ticket's mailbox belongs to; a Follow-up Ticket resolves through its active subscription. */
  private threadForMailbox(ticketId: string): Thread {
    const owned = this.db.prepare("SELECT id FROM threads WHERE ticket_id=? ORDER BY created_at LIMIT 1")
      .get(ticketId) as { id: string } | undefined;
    if (owned) return this.getThread(owned.id);
    const subscribed = this.db.prepare(`SELECT thread_id AS id FROM subscriptions
      WHERE ticket_id=? AND active=1 ORDER BY created_at LIMIT 1`)
      .get(ticketId) as { id: string } | undefined;
    if (!subscribed) throw new Error(`Thread not found for Ticket: ${ticketId}`);
    return this.getThread(subscribed.id);
  }

  findThreadByExternalKey(
    sourceKind: SourceKind,
    sourceInstanceId: string,
    externalKey: string,
  ): Thread | null {
    const row = this.db.prepare(`SELECT id FROM threads
      WHERE source_kind=? AND source_instance_id=? AND external_key=?`)
      .get(sourceKind, sourceInstanceId, externalKey) as { id: string } | undefined;
    return row ? this.getThread(row.id) : null;
  }

  /**
   * P2-011: a user-confirmed review rework is routed as a local follow-up. It gets its own
   * local_panel thread so external GitHub/Feishu polling remains disabled and independent.
   */
  ensureReviewFeedbackThread(input: {
    parentTicketId: string;
    projectId: string;
    externalKey: string;
    title: string;
  }): Thread {
    return this.transaction(() => {
      const parent = this.getTask(input.parentTicketId);
      if (parent.projectId !== input.projectId) throw new Error("Review feedback thread belongs to another project.");
      const existing = this.findThreadByExternalKey("local_panel", "assistant-review", input.externalKey);
      if (existing) return existing;
      const id = `TH-RV-${randomUUID().slice(0, 12).toUpperCase()}`;
      const now = new Date().toISOString();
      this.db.prepare(
        `INSERT INTO threads(id, source_kind, source_instance_id, external_key, project_id,
          ticket_id, title, state, metadata_json, created_at, updated_at)
         VALUES (?, 'local_panel', 'assistant-review', ?, ?, ?, ?, 'ACTIVE', '{}', ?, ?)`,
      ).run(id, input.externalKey, input.projectId, input.parentTicketId, input.title.slice(0, 200), now, now);
      return this.getThread(id);
    });
  }

  listSubscriptions(threadId?: string): Subscription[] {
    const rows = threadId
      ? this.db.prepare("SELECT * FROM subscriptions WHERE thread_id=? ORDER BY created_at").all(threadId)
      : this.db.prepare("SELECT * FROM subscriptions ORDER BY created_at").all();
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id), threadId: String(row.thread_id), ticketId: String(row.ticket_id),
      active: Number(row.active) === 1, createdAt: String(row.created_at),
    }));
  }

  listTriggers(input: { state?: TriggerState; ticketId?: string; limit?: number } = {}): Trigger[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (input.state) { clauses.push("state=?"); values.push(input.state); }
    if (input.ticketId) { clauses.push("ticket_id=?"); values.push(input.ticketId); }
    values.push(input.limit ?? 200);
    const rows = this.db.prepare(`SELECT * FROM triggers ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY priority DESC, created_at LIMIT ?`).all(...values) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.triggerFromRow(row));
  }

  private triggerFromRow(row: Record<string, unknown>): Trigger {
    return {
      id: String(row.id), threadId: String(row.thread_id), sourceEventId: String(row.source_event_id),
      ticketId: String(row.ticket_id), dedupKey: String(row.dedup_key), priority: Number(row.priority),
      state: String(row.state) as TriggerState, attempts: Number(row.attempts),
      error: row.error === null ? null : String(row.error), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  claimRouterBatch(limit: number): Trigger[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Router batch size must be 1-100.");
    return this.transaction(() => {
      const rows = this.db.prepare(`SELECT current.* FROM triggers current
        WHERE current.state='QUEUED'
          AND NOT EXISTS (
            SELECT 1 FROM triggers previous
            WHERE previous.thread_id=current.thread_id
              AND (previous.created_at < current.created_at OR (previous.created_at = current.created_at AND previous.id < current.id))
              AND previous.state IN ('QUEUED','PROCESSING')
          )
        ORDER BY current.priority DESC, current.created_at
        LIMIT ?`).all(limit * 4) as unknown as Array<Record<string, unknown>>;
      const selected: Array<Record<string, unknown>> = [];
      const threads = new Set<string>();
      for (const row of rows) {
        const threadId = String(row.thread_id);
        if (threads.has(threadId)) continue;
        threads.add(threadId);
        selected.push(row);
        if (selected.length >= limit) break;
      }
      const now = new Date().toISOString();
      for (const row of selected) {
        this.db.prepare("UPDATE triggers SET state='PROCESSING', attempts=attempts+1, error=NULL, updated_at=? WHERE id=? AND state='QUEUED'")
          .run(now, String(row.id));
      }
      return selected.map((row) => this.triggerFromRow({ ...row, state: "PROCESSING", attempts: Number(row.attempts) + 1, updated_at: now }));
    });
  }

  requeueProcessingTriggers(): number {
    const result = this.db.prepare("UPDATE triggers SET state='QUEUED', updated_at=? WHERE state='PROCESSING'")
      .run(new Date().toISOString());
    return Number(result.changes);
  }

  markTrigger(id: string, state: TriggerState, error: string | null = null): void {
    this.db.prepare("UPDATE triggers SET state=?, error=?, updated_at=? WHERE id=?")
      .run(state, error, new Date().toISOString(), id);
  }

  listInputs(input: { ticketId?: string; state?: InputState; limit?: number } = {}): MailboxInput[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (input.ticketId) { clauses.push("ticket_id=?"); values.push(input.ticketId); }
    if (input.state) { clauses.push("state=?"); values.push(input.state); }
    values.push(input.limit ?? 200);
    const rows = this.db.prepare(`SELECT * FROM inputs ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY priority DESC, created_at, rowid LIMIT ?`).all(...values) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.inputFromRow(row));
  }

  getInput(id: string): MailboxInput {
    const row = this.db.prepare("SELECT * FROM inputs WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Input not found: ${id}`);
    return this.inputFromRow(row);
  }

  getInputByTrigger(triggerId: string): MailboxInput | null {
    const row = this.db.prepare("SELECT * FROM inputs WHERE trigger_id=?").get(triggerId) as Record<string, unknown> | undefined;
    return row ? this.inputFromRow(row) : null;
  }

  private inputFromRow(row: Record<string, unknown>): MailboxInput {
    return {
      id: String(row.id), ticketId: String(row.ticket_id), threadId: String(row.thread_id),
      triggerId: String(row.trigger_id), dedupKey: String(row.dedup_key), body: String(row.body),
      priority: Number(row.priority), state: String(row.state) as InputState,
      deliveryAttempt: Number(row.delivery_attempt),
      deliveryOperationId: row.delivery_operation_id ? String(row.delivery_operation_id) : null,
      deliveryAssignmentId: row.delivery_assignment_id ? String(row.delivery_assignment_id) : null,
      deliveredAt: row.delivered_at ? String(row.delivered_at) : null,
      observedAt: row.observed_at ? String(row.observed_at) : null,
      actedAt: row.acted_at ? String(row.acted_at) : null,
      dispositionReason: row.disposition_reason ? String(row.disposition_reason) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  receiveFollowUp(input: {
    ticketId: string; body: string; actor: string; dedupKey: string; priority?: number;
    intent?: "follow_up" | "reroute";
    sourceKind?: SourceKind;
    sourceInstanceId?: string;
    sourceMetadata?: Record<string, unknown>;
  }): MailboxInput {
    const body = input.body.trim();
    if (body.length < 1 || body.length > 12000) throw new Error("Follow-up input must be 1-12000 characters.");
    const dedupKey = input.dedupKey.trim();
    if (dedupKey.length < 1 || dedupKey.length > 300) throw new Error("Input dedup key must be 1-300 characters.");
    return this.transaction(() => {
      const triggerKey = `trigger:${input.ticketId}:${dedupKey}`;
      const existing = this.db.prepare("SELECT id FROM inputs WHERE dedup_key=?").get(`input:${input.ticketId}:${dedupKey}`) as { id: string } | undefined;
      if (existing) return this.getInput(existing.id);
      const task = this.getTask(input.ticketId);
      if ((TERMINAL_TICKET_STATES as readonly string[]).includes(task.state)) {
        throw new Error(`Cannot add a follow-up to terminal Ticket state ${task.state}.`);
      }
      // A Follow-up Ticket owns no Thread row of its own; it is attached to the
      // root Thread through an active subscription, so its mailbox resolves there.
      const thread = this.threadForMailbox(input.ticketId);
      const subscription = this.db.prepare("SELECT active FROM subscriptions WHERE thread_id=? AND ticket_id=?")
        .get(thread.id, input.ticketId) as { active: number } | undefined;
      if (!subscription || Number(subscription.active) !== 1) {
        throw new Error("Thread subscription is inactive.");
      }
      const settings = this.getSystemBudgetSettings();
      const queued = this.db.prepare("SELECT COUNT(*) AS count FROM triggers WHERE state IN ('QUEUED','PROCESSING')").get() as { count: number };
      if (Number(queued.count) >= settings.backpressureLimit) throw new Error("ROUTER_QUEUE_FULL");
      const now = new Date().toISOString();
      const eventId = randomUUID();
      const event: SourceEvent = {
        id: eventId,
        sourceKind: input.sourceKind ?? "local_panel",
        sourceInstanceId: input.sourceInstanceId ?? thread.sourceInstanceId,
        receivedAt: now, actor: { id: input.actor, displayName: input.actor }, requestText: body,
        metadata: {
          ...(input.sourceMetadata ?? {}),
          ticketId: input.ticketId, threadId: thread.id,
          followUp: input.intent !== "reroute", reroute: input.intent === "reroute",
        },
      };
      this.db.prepare("INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES (?, ?, ?, ?, ?)")
        .run(eventId, thread.projectId, JSON.stringify(event), now, input.ticketId);
      const triggerId = `TR-${eventId}`;
      const inputId = `IN-${eventId}`;
      const priority = Math.max(1, Math.min(100, input.priority ?? 90));
      this.db.prepare(`INSERT INTO triggers(id, thread_id, source_event_id, ticket_id, dedup_key, priority, state, attempts, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?)`)
        .run(triggerId, thread.id, eventId, input.ticketId, triggerKey, priority, now, now);
      this.db.prepare(`INSERT INTO inputs(id, ticket_id, thread_id, trigger_id, dedup_key, body, priority, state,
        delivery_attempt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ASSIGNED', 0, ?, ?)`)
        .run(inputId, input.ticketId, thread.id, triggerId, `input:${input.ticketId}:${dedupKey}`, body, priority, now, now);
      this.db.prepare("UPDATE threads SET updated_at=? WHERE id=?").run(now, thread.id);
      this.appendEvent(input.ticketId, {
        type: "input_stored", message: "Follow-up input persisted before delivery.",
        data: { inputId, triggerId, dedupKey, priority },
      });
      return this.getInput(inputId);
    });
  }

  prepareInputDelivery(id: string, operationId: string, assignmentId: string): MailboxInput {
    return this.transaction(() => {
      const input = this.getInput(id);
      if (["OBSERVED", "ACTED", "HANDED_BACK", "DROPPED", "EXPIRED"].includes(input.state)) {
        throw new Error(`Input ${id} cannot be delivered from state ${input.state}.`);
      }
      this.db.prepare(`UPDATE inputs SET delivery_attempt=delivery_attempt+1, delivery_operation_id=?,
        delivery_assignment_id=?, disposition_reason=NULL, updated_at=? WHERE id=?`)
        .run(operationId, assignmentId, new Date().toISOString(), id);
      return this.getInput(id);
    });
  }

  markInputDelivered(id: string, operationId: string): MailboxInput {
    return this.transaction(() => {
      const input = this.getInput(id);
      if (input.deliveryOperationId === operationId && input.state === "DELIVERED") return input;
      if (input.deliveryOperationId !== operationId) throw new Error("Input delivery operation does not match the persisted attempt.");
      const now = new Date().toISOString();
      const result = this.db.prepare(`UPDATE inputs SET state='DELIVERED', delivered_at=COALESCE(delivered_at, ?), updated_at=?
        WHERE id=? AND delivery_operation_id=? AND state IN ('ASSIGNED','DELIVERY_FAILED','DELIVERED')`)
        .run(now, now, id, operationId);
      if (Number(result.changes) !== 1) throw new Error("Input delivery transition was rejected.");
      return this.getInput(id);
    });
  }

  markInputDeliveryFailed(id: string, operationId: string, reason: string): void {
    this.db.prepare(`UPDATE inputs SET state='DELIVERY_FAILED', disposition_reason=?, updated_at=?
      WHERE id=? AND delivery_operation_id=? AND state IN ('ASSIGNED','DELIVERY_FAILED')`)
      .run(reason.slice(0, 2000), new Date().toISOString(), id, operationId);
  }

  applyWorkerInputStates(ticketId: string, values: Array<{ id: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>): void {
    this.transaction(() => {
      const rank: Record<InputState, number> = {
        STORED: 0, ASSIGNED: 1, DELIVERY_FAILED: 1, DELIVERED: 2, OBSERVED: 3, ACTED: 4,
        HANDED_BACK: 4, DROPPED: 4, EXPIRED: 4,
      };
      for (const value of values) {
        const input = this.getInput(value.id);
        if (input.ticketId !== ticketId) throw new Error("Worker reported an Input from another Ticket.");
        if (rank[value.state] <= rank[input.state]) continue;
        const now = new Date().toISOString();
        const timestamp = value.state === "DELIVERED" ? "delivered_at" : value.state === "OBSERVED" ? "observed_at" : "acted_at";
        this.db.prepare(`UPDATE inputs SET state=?, ${timestamp}=COALESCE(${timestamp}, ?), updated_at=? WHERE id=?`)
          .run(value.state, now, now, value.id);
      }
    });
  }

  markInputDisposition(id: string, state: Extract<InputState, "HANDED_BACK" | "DROPPED" | "EXPIRED">, reason: string): void {
    this.db.prepare("UPDATE inputs SET state=?, disposition_reason=?, updated_at=? WHERE id=? AND state NOT IN ('ACTED','DROPPED','EXPIRED','HANDED_BACK')")
      .run(state, reason.slice(0, 2000), new Date().toISOString(), id);
  }

  deliverableInputs(ticketId: string, assignmentId: string): MailboxInput[] {
    const rows = this.db.prepare(`SELECT i.* FROM inputs i JOIN triggers t ON t.id=i.trigger_id
      WHERE i.ticket_id=? AND t.state='ROUTED' AND (
        i.state IN ('ASSIGNED','DELIVERY_FAILED') OR
        (i.state='DELIVERED' AND i.observed_at IS NULL AND i.delivery_assignment_id IS NOT ?)
      ) ORDER BY i.priority DESC, i.created_at, i.rowid`).all(ticketId, assignmentId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.inputFromRow(row));
  }

  getRouterSession(id = "router-main"): RouterSession {
    const row = this.db.prepare("SELECT * FROM router_sessions WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Router session not found: ${id}`);
    return {
      id: String(row.id), state: String(row.state) as RouterSession["state"], cursor: Number(row.cursor),
      summaryVersion: Number(row.summary_version), summary: String(row.summary),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  updateRouterSession(id: string, patch: Partial<Pick<RouterSession, "state" | "summary" | "summaryVersion">>): void {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    if (patch.state !== undefined) { sets.push("state=?"); values.push(patch.state); }
    if (patch.summary !== undefined) { sets.push("summary=?"); values.push(patch.summary); }
    if (patch.summaryVersion !== undefined) { sets.push("summary_version=?"); values.push(patch.summaryVersion); }
    if (!sets.length) return;
    values.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE router_sessions SET ${sets.join(",")}, updated_at=? WHERE id=?`).run(...values);
  }

  appendRouterMessage(input: { sessionId?: string; role: RouterMessage["role"]; content: Record<string, unknown> }): RouterMessage {
    return this.transaction(() => {
      const sessionId = input.sessionId ?? "router-main";
      const session = this.getRouterSession(sessionId);
      const sequence = session.cursor + 1;
      const now = new Date().toISOString();
      const id = randomUUID();
      this.db.prepare(`INSERT INTO router_messages(id, session_id, sequence, role, content_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, sessionId, sequence, input.role, JSON.stringify(input.content), now);
      this.db.prepare("UPDATE router_sessions SET cursor=?, updated_at=? WHERE id=?").run(sequence, now, sessionId);
      return { id, sessionId, sequence, role: input.role, content: input.content, createdAt: now };
    });
  }

  listRouterMessages(limit = 100, sessionId = "router-main"): RouterMessage[] {
    const rows = this.db.prepare(`SELECT * FROM router_messages WHERE session_id=? ORDER BY sequence DESC LIMIT ?`)
      .all(sessionId, limit) as unknown as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => ({
      id: String(row.id), sessionId: String(row.session_id), sequence: Number(row.sequence),
      role: String(row.role) as RouterMessage["role"], content: JSON.parse(String(row.content_json)) as Record<string, unknown>,
      createdAt: String(row.created_at),
    }));
  }

  saveRouterCheckpoint(input: { sessionId?: string; summary: string; summaryVersion: number; state: Record<string, unknown> }): RouterCheckpoint {
    return this.transaction(() => {
      const sessionId = input.sessionId ?? "router-main";
      const session = this.getRouterSession(sessionId);
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO router_checkpoints(id, session_id, sequence, cursor, summary, summary_version, state_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, sessionId, session.cursor, session.cursor, input.summary, input.summaryVersion, JSON.stringify(input.state), now);
      this.updateRouterSession(sessionId, { summary: input.summary, summaryVersion: input.summaryVersion });
      return {
        id, sessionId, sequence: session.cursor, cursor: session.cursor, summary: input.summary,
        summaryVersion: input.summaryVersion, state: input.state, createdAt: now,
      };
    });
  }

  getLatestRouterCheckpoint(sessionId = "router-main"): RouterCheckpoint | null {
    const row = this.db.prepare("SELECT * FROM router_checkpoints WHERE session_id=? ORDER BY sequence DESC LIMIT 1").get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id), sessionId: String(row.session_id), sequence: Number(row.sequence), cursor: Number(row.cursor),
      summary: String(row.summary), summaryVersion: Number(row.summary_version),
      state: JSON.parse(String(row.state_json)) as Record<string, unknown>, createdAt: String(row.created_at),
    };
  }

  listRouterContext(limit = 12, filter: {
    sourceKind?: Thread["sourceKind"];
    sourceInstanceId?: string;
    projectId?: string;
    excludeTicketId?: string;
  } = {}): Array<{ threadId: string; ticketId: string; title: string; state: TicketState; goal: string | null; summary: string }> {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (filter.sourceKind) { clauses.push("th.source_kind=?"); values.push(filter.sourceKind); }
    if (filter.sourceInstanceId) { clauses.push("th.source_instance_id=?"); values.push(filter.sourceInstanceId); }
    if (filter.projectId) { clauses.push("th.project_id=?"); values.push(filter.projectId); }
    if (filter.excludeTicketId) { clauses.push("th.ticket_id<>?"); values.push(filter.excludeTicketId); }
    values.push(limit);
    const rows = this.db.prepare(`SELECT th.id thread_id, th.ticket_id, th.title, t.state,
      COALESCE(json_extract(t.proposal_json, '$.goal'), t.request_text) goal
      FROM threads th JOIN tasks t ON t.id=th.ticket_id
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY th.updated_at DESC LIMIT ?`).all(...values) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      threadId: String(row.thread_id), ticketId: String(row.ticket_id), title: String(row.title),
      state: String(row.state) as TicketState, goal: row.goal === null ? null : String(row.goal),
      summary: `${String(row.title)} | ${String(row.state)} | ${row.goal === null ? "" : String(row.goal)}`.slice(0, 1000),
    }));
  }

  createOutboxMessage(input: {
    ticketId: string;
    inputId?: string | null;
    actionKind: string;
    payload: Record<string, unknown>;
    target?: OutboxTarget;
    idempotencyKey: string;
  }): OutboxMessage {
    return this.transaction(() => {
      if (!input.actionKind.trim() || input.actionKind.length > 100) throw new Error("Outbox actionKind must be 1-100 characters.");
      if (!input.idempotencyKey.trim() || input.idempotencyKey.length > 300) throw new Error("Outbox idempotencyKey must be 1-300 characters.");
      const task = this.getTask(input.ticketId);
      const thread = this.getThreadByTicket(input.ticketId);
      const target: OutboxTarget = input.target ?? {
        kind: "legacy",
        sourceKind: thread.sourceKind,
        sourceInstanceId: thread.sourceInstanceId,
        externalThreadKey: thread.externalKey,
        locator: `ticket:${input.ticketId}`,
      };
      this.validateOutboxTarget(input.ticketId, target, thread);
      if (target.kind !== "legacy" && !task.mandate) {
        throw new Error("A targeted Outbox action requires an active Mandate.");
      }
      if (input.inputId) {
        const mailbox = this.getInput(input.inputId);
        if (mailbox.ticketId !== input.ticketId) throw new Error("Outbox Input belongs to another Ticket.");
      }
      const payloadDigest = sha256(canonicalJson(input.payload));
      const targetDigest = sha256(canonicalJson(target));
      const sessionKey = sha256(canonicalJson({
        sourceKind: target.sourceKind,
        sourceInstanceId: target.sourceInstanceId,
        externalThreadKey: target.externalThreadKey,
      }));
      const reconciliationKey = sha256(canonicalJson({
        actionKind: input.actionKind,
        targetDigest,
        payloadDigest,
      }));
      const existing = this.db.prepare("SELECT * FROM outbox_messages WHERE idempotency_key=?").get(input.idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) {
        if (
          String(existing.payload_digest) !== payloadDigest ||
          String(existing.ticket_id) !== input.ticketId ||
          String(existing.action_kind) !== input.actionKind ||
          String(existing.target_digest ?? "") !== targetDigest ||
          String(existing.session_key ?? "") !== sessionKey
        ) {
          throw new Error("Outbox idempotency key replay has different immutable inputs.");
        }
        return this.outboxFromRow(existing);
      }
      const nextSequence = this.db.prepare(`SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
        FROM outbox_messages WHERE session_key=?`).get(sessionKey) as { sequence: number };
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO outbox_messages(
        id, ticket_id, input_id, action_kind, payload_json, payload_digest,
        idempotency_key, state, mandate_id, target_kind, source_kind, source_instance_id,
        external_thread_key, target_json, target_digest, session_key, sequence,
        reconciliation_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id,
          input.ticketId,
          input.inputId ?? null,
          input.actionKind,
          JSON.stringify(input.payload),
          payloadDigest,
          input.idempotencyKey,
          task.mandate?.mandateId ?? null,
          target.kind,
          target.sourceKind,
          target.sourceInstanceId,
          target.externalThreadKey,
          JSON.stringify(target),
          targetDigest,
          sessionKey,
          Number(nextSequence.sequence),
          reconciliationKey,
          now,
          now,
        );
      return this.getOutboxMessage(id);
    });
  }

  private validateOutboxTarget(ticketId: string, target: OutboxTarget, thread: Thread): void {
    if (target.sourceKind !== thread.sourceKind ||
        target.sourceInstanceId !== thread.sourceInstanceId ||
        target.externalThreadKey !== thread.externalKey) {
      throw new Error("Outbox target does not match the Ticket's external Thread.");
    }
    if (!target.locator || target.locator.length > 500) throw new Error("Outbox target locator must be 1-500 characters.");
    if (target.kind === "github_issue_comment" && !/^(issue|pull_request):[1-9]\d*$/.test(target.locator)) {
      throw new Error("GitHub comment target locator must be issue:<number> or pull_request:<number>.");
    }
    if (target.kind === "github_pull_request" && target.locator !== "repository") {
      throw new Error("GitHub Pull Request target locator must be repository.");
    }
    if (target.kind === "github_git_ref" &&
        !/^git_ref:refs\/(heads|tags)\/[A-Za-z0-9._/-]{1,400}$/.test(target.locator)) {
      throw new Error("GitHub Git Ref target locator must identify refs/heads/* or refs/tags/*.");
    }
    if (target.kind === "feishu_message" &&
        !/^(chat|thread):(oc|omt?)_[A-Za-z0-9_-]{1,64}$/.test(target.locator)) {
      throw new Error("Feishu message target locator must be chat:oc_* or thread:omt_*.");
    }
    if (target.kind === "legacy" && target.locator !== `ticket:${ticketId}`) {
      throw new Error("Legacy Outbox target must bind to its Ticket.");
    }
  }

  listOutboxMessages(limit = 200): OutboxMessage[] {
    const rows = this.db.prepare("SELECT * FROM outbox_messages ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.outboxFromRow(row));
  }

  listOutboxMessagesForSession(sessionKey: string): OutboxMessage[] {
    const rows = this.db.prepare(`SELECT * FROM outbox_messages
      WHERE session_key=? ORDER BY sequence, created_at`).all(sessionKey) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.outboxFromRow(row));
  }

  getOutboxMessage(id: string): OutboxMessage {
    const row = this.db.prepare("SELECT * FROM outbox_messages WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Outbox message not found: ${id}`);
    return this.outboxFromRow(row);
  }

  private outboxFromRow(row: Record<string, unknown>): OutboxMessage {
    const ticketId = String(row.ticket_id);
    const target: OutboxTarget = row.target_json
      ? JSON.parse(String(row.target_json)) as OutboxTarget
      : {
        kind: "legacy",
        sourceKind: "local_panel",
        sourceInstanceId: ticketId,
        externalThreadKey: `legacy:${ticketId}`,
        locator: `ticket:${ticketId}`,
      };
    return {
      id: String(row.id), ticketId, inputId: row.input_id ? String(row.input_id) : null,
      mandateId: row.mandate_id ? String(row.mandate_id) : null,
      actionKind: String(row.action_kind), payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      payloadDigest: String(row.payload_digest), idempotencyKey: String(row.idempotency_key),
      target,
      targetDigest: row.target_digest ? String(row.target_digest) : String(row.payload_digest),
      sessionKey: row.session_key
        ? String(row.session_key)
        : sha256(canonicalJson({
          sourceKind: target.sourceKind,
          sourceInstanceId: target.sourceInstanceId,
          externalThreadKey: target.externalThreadKey,
        })),
      sequence: row.sequence === null || row.sequence === undefined ? 1 : Number(row.sequence),
      reconciliationKey: row.reconciliation_key
        ? String(row.reconciliation_key)
        : sha256(canonicalJson({
          actionKind: String(row.action_kind),
          targetDigest: row.target_digest ? String(row.target_digest) : String(row.payload_digest),
          payloadDigest: String(row.payload_digest),
        })),
      state: String(row.state) as OutboxState,
      approvalHash: row.approval_hash ? String(row.approval_hash) : null,
      exactApprovalHash: row.exact_approval_hash ? String(row.exact_approval_hash) : null,
      approvedBy: row.approved_by ? String(row.approved_by) : null,
      approvedAt: row.approved_at ? String(row.approved_at) : null,
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      attempts: Number(row.attempts), receipt: row.receipt_json ? JSON.parse(String(row.receipt_json)) as Record<string, unknown> : null,
      lastError: row.last_error ? String(row.last_error) : null,
      cancelledBy: row.cancelled_by ? String(row.cancelled_by) : null,
      cancelledAt: row.cancelled_at ? String(row.cancelled_at) : null,
      cancelledReason: row.cancelled_reason ? String(row.cancelled_reason) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  approveOutboxMessage(input: {
    id: string; payloadDigest: string; approvalHash: string; approvedBy: string; expiresAt: string;
  }): OutboxMessage {
    return this.transaction(() => {
      const message = this.getOutboxMessage(input.id);
      this.assertOutboxBytesIntegrity(message);
      if (message.state !== "PENDING") throw new Error(`Outbox message cannot be approved from state ${message.state}.`);
      if (message.payloadDigest !== input.payloadDigest) throw new Error("Outbox approval payload digest does not match.");
      const task = this.getTask(message.ticketId);
      if (!task.approvalHash || task.approvalHash !== input.approvalHash) throw new Error("Outbox approval hash does not match the active Mandate.");
      if (!Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.now()) throw new Error("Outbox approval expiry must be in the future.");
      assertHumanApprovalPrincipal(input.approvedBy, "Outbox approval");
      const exactApprovalHash = sha256(canonicalJson({
        messageId: message.id,
        payloadDigest: message.payloadDigest,
        targetDigest: message.targetDigest,
        reconciliationKey: message.reconciliationKey,
        mandateApprovalHash: input.approvalHash,
        approvedBy: input.approvedBy,
        expiresAt: input.expiresAt,
      }));
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE outbox_messages SET state='APPROVED', approval_hash=?, exact_approval_hash=?,
        approved_by=?, approved_at=?, expires_at=?, updated_at=?
        WHERE id=? AND state='PENDING'`)
        .run(input.approvalHash, exactApprovalHash, input.approvedBy, now, input.expiresAt, now, input.id);
      return this.getOutboxMessage(input.id);
    });
  }

  beginOutboxDispatch(id: string, approvalHash: string): OutboxMessage {
    return this.transaction(() => {
      const message = this.getOutboxMessage(id);
      this.assertOutboxBytesIntegrity(message);
      if (message.state === "DISPATCHED") return message;
      if (message.state === "UNKNOWN") throw new Error("Outbox outcome is UNKNOWN and must be reconciled before any retry.");
      if (message.state !== "APPROVED") throw new Error(`Outbox message cannot be dispatched from state ${message.state}.`);
      if (message.approvalHash !== approvalHash) throw new Error("Outbox dispatch approval no longer matches.");
      if (!message.expiresAt || Date.parse(message.expiresAt) <= Date.now()) throw new Error("Outbox approval has expired.");
      this.assertOutboxAuthority(message);
      const task = this.getTask(message.ticketId);
      if (!task.approvalHash || task.approvalHash !== message.approvalHash) {
        throw new Error("Outbox dispatch Mandate is no longer active.");
      }
      const earlier = this.db.prepare(`SELECT COUNT(*) AS count FROM outbox_messages
        WHERE session_key=? AND sequence<? AND state IN ('PENDING','APPROVED','DISPATCHED','UNKNOWN')`)
        .get(message.sessionKey, message.sequence) as { count: number };
      if (Number(earlier.count) > 0) {
        throw new Error("Outbox session ordering blocks this dispatch until earlier messages settle.");
      }
      this.db.prepare("UPDATE outbox_messages SET state='DISPATCHED', attempts=attempts+1, last_error=NULL, updated_at=? WHERE id=?")
        .run(new Date().toISOString(), id);
      return this.getOutboxMessage(id);
    });
  }

  private assertOutboxBytesIntegrity(message: OutboxMessage): void {
    if (sha256(canonicalJson(message.payload)) !== message.payloadDigest) {
      throw new Error("Outbox payload no longer matches its approved digest.");
    }
    if (message.target.kind !== "legacy" && sha256(canonicalJson(message.target)) !== message.targetDigest) {
      throw new Error("Outbox target no longer matches its approved digest.");
    }
  }

  private assertOutboxAuthority(message: OutboxMessage): void {
    this.assertOutboxBytesIntegrity(message);
    if (message.target.kind !== "legacy") {
      const task = this.getTask(message.ticketId);
      if (!task.mandate || !message.mandateId || task.mandate.mandateId !== message.mandateId) {
        throw new Error("Outbox action Mandate is no longer active.");
      }
    }
  }

  completeOutboxMessage(id: string, receipt: Record<string, unknown>): OutboxMessage {
    return this.transaction(() => {
      const message = this.getOutboxMessage(id);
      this.assertOutboxBytesIntegrity(message);
      if (message.state !== "DISPATCHED") {
        throw new Error(`Only a DISPATCHED Outbox message can succeed; current state is ${message.state}.`);
      }
      this.assertOutboxReceipt(message, receipt);
      this.db.prepare(`UPDATE outbox_messages SET state='SUCCEEDED', receipt_json=?, last_error=NULL, updated_at=?
        WHERE id=? AND state='DISPATCHED'`)
        .run(JSON.stringify(receipt), new Date().toISOString(), id);
      return this.getOutboxMessage(id);
    });
  }

  failOutboxMessage(id: string, reason: string): OutboxMessage {
    return this.transaction(() => {
      const message = this.getOutboxMessage(id);
      if (message.state !== "DISPATCHED") {
        throw new Error(`Only a DISPATCHED Outbox message can fail; current state is ${message.state}.`);
      }
      this.db.prepare(`UPDATE outbox_messages SET state='FAILED', last_error=?, updated_at=?
        WHERE id=? AND state='DISPATCHED'`)
        .run(reason.slice(0, 2000), new Date().toISOString(), id);
      return this.getOutboxMessage(id);
    });
  }

  cancelOutboxMessage(input: { id: string; cancelledBy: string; reason: string }): OutboxMessage {
    return this.transaction(() => {
      const message = this.getOutboxMessage(input.id);
      if (!["PENDING", "APPROVED", "FAILED"].includes(message.state)) {
        throw new Error(`Outbox message cannot be cancelled from state ${message.state}.`);
      }
      const now = new Date().toISOString();
      const result = this.db.prepare(`UPDATE outbox_messages SET state='CANCELLED', cancelled_by=?,
        cancelled_at=?, cancelled_reason=?, updated_at=?
        WHERE id=? AND state=?`)
        .run(
          input.cancelledBy,
          now,
          input.reason.slice(0, 2000),
          now,
          input.id,
          message.state,
        );
      if (Number(result.changes) !== 1) throw new Error("Outbox cancellation lost a concurrent state transition.");
      return this.getOutboxMessage(input.id);
    });
  }

  private assertOutboxReceipt(message: OutboxMessage, receipt: Record<string, unknown>): void {
    if (Object.keys(receipt).length === 0) throw new Error("An Outbox receipt cannot be empty.");
    if (message.target.kind === "legacy") return;
    if (receipt.payloadDigest !== message.payloadDigest ||
        receipt.targetDigest !== message.targetDigest) {
      throw new Error("Outbox receipt does not match the approved target and payload digests.");
    }
    if (typeof receipt.verifiedAt !== "string" || !Number.isFinite(Date.parse(receipt.verifiedAt))) {
      throw new Error("Outbox receipt requires a valid verifiedAt timestamp.");
    }
  }

  markOutboxUnknown(id: string, reason: string): OutboxMessage {
    return this.transaction(() => {
      const message = this.getOutboxMessage(id);
      this.assertOutboxBytesIntegrity(message);
      if (message.state === "UNKNOWN") return message;
      if (message.state !== "DISPATCHED") throw new Error(`Only a DISPATCHED Outbox message can become UNKNOWN; current state is ${message.state}.`);
      this.db.prepare("UPDATE outbox_messages SET state='UNKNOWN', last_error=?, updated_at=? WHERE id=?")
        .run(reason.slice(0, 2000), new Date().toISOString(), id);
      return this.getOutboxMessage(id);
    });
  }

  reconcileOutboxMessage(input: { id: string; found: boolean | null; receipt?: Record<string, unknown>; reason?: string }): OutboxMessage {
    return this.transaction(() => {
      const message = this.getOutboxMessage(input.id);
      if (message.state !== "UNKNOWN") throw new Error("Only an UNKNOWN Outbox message requires reconciliation.");
      if (input.found === null) {
        this.db.prepare("UPDATE outbox_messages SET last_error=?, updated_at=? WHERE id=?")
          .run((input.reason ?? "External outcome remains unresolved; manual review is required.").slice(0, 2000), new Date().toISOString(), input.id);
        return this.getOutboxMessage(input.id);
      }
      const now = new Date().toISOString();
      if (input.found) {
        if (!input.receipt) throw new Error("A found external action requires a verified receipt.");
        this.assertOutboxReceipt(message, input.receipt);
        this.db.prepare("UPDATE outbox_messages SET state='SUCCEEDED', receipt_json=?, last_error=NULL, updated_at=? WHERE id=?")
          .run(JSON.stringify(input.receipt), now, input.id);
      } else {
        this.db.prepare("UPDATE outbox_messages SET state='FAILED', last_error=?, updated_at=? WHERE id=?")
          .run((input.reason ?? "Verified not found; message remains failed and is not retried automatically.").slice(0, 2000), now, input.id);
      }
      return this.getOutboxMessage(input.id);
    });
  }

  getSystemBudgetSettings(): SystemBudgetSettings {
    const row = this.db.prepare("SELECT settings_json FROM system_budget_settings WHERE singleton=1").get() as { settings_json: string } | undefined;
    if (!row) throw new Error("System budget settings are missing.");
    const parsed = JSON.parse(row.settings_json) as Partial<SystemBudgetSettings>;
    const values: SystemBudgetSettings = {
      dailyLimit: Number(parsed.dailyLimit), weeklyLimit: Number(parsed.weeklyLimit),
      backpressureLimit: Number(parsed.backpressureLimit), batchSize: Number(parsed.batchSize),
    };
    for (const [name, value] of Object.entries(values)) {
      if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid system budget setting ${name}.`);
    }
    if (values.dailyLimit > values.weeklyLimit) throw new Error("System daily limit cannot exceed the weekly limit.");
    return values;
  }

  updateSystemBudgetSettings(settings: SystemBudgetSettings): SystemBudgetSettings {
    return this.transaction(() => {
      for (const [name, value] of Object.entries(settings)) {
        if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid system budget setting ${name}.`);
      }
      if (settings.dailyLimit > settings.weeklyLimit) throw new Error("System daily limit cannot exceed the weekly limit.");
      this.db.prepare("UPDATE system_budget_settings SET settings_json=?, updated_at=? WHERE singleton=1")
        .run(JSON.stringify(settings), new Date().toISOString());
      this.db.prepare("UPDATE control_meta SET value='1', updated_at=? WHERE key='system_budget_configured'")
        .run(new Date().toISOString());
      return this.getSystemBudgetSettings();
    });
  }

  getSystemBudgetUsage(now = new Date()): SystemBudgetUsage {
    const settings = this.getSystemBudgetSettings();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const day = now.getUTCDay() || 7;
    const weekStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day + 1)).toISOString();
    const used = this.db.prepare("SELECT COALESCE(SUM(total),0) total FROM system_usage_records WHERE created_at>=?").get(dayStart) as { total: number };
    const dailyUsed = Number(used.total);
    const weeklyUsed = Number((this.db.prepare("SELECT COALESCE(SUM(total),0) total FROM system_usage_records WHERE created_at>=?").get(weekStart) as { total: number }).total);
    const dailyReserved = Number((this.db.prepare("SELECT COALESCE(SUM(amount),0) total FROM system_usage_reservations WHERE created_at>=?").get(dayStart) as { total: number }).total);
    const weeklyReserved = Number((this.db.prepare("SELECT COALESCE(SUM(amount),0) total FROM system_usage_reservations WHERE created_at>=?").get(weekStart) as { total: number }).total);
    const categories = this.db.prepare("SELECT category, SUM(total) total FROM system_usage_records WHERE created_at>=? GROUP BY category ORDER BY category")
      .all(weekStart) as unknown as Array<{ category: string; total: number }>;
    const assistantDay = this.categoryUsageSince(ASSISTANT_BUDGET_CATEGORY, dayStart);
    const assistantWeek = this.categoryUsageSince(ASSISTANT_BUDGET_CATEGORY, weekStart);
    return {
      daily: { used: dailyUsed, reserved: dailyReserved, limit: settings.dailyLimit },
      weekly: { used: weeklyUsed, reserved: weeklyReserved, limit: settings.weeklyLimit },
      byCategory: Object.fromEntries(categories.map((row) => [row.category, Number(row.total)])),
      // The limits are the shared ones above; the assistant has no separate limits. Only what the assistant
      // itself has spent (and still holds reserved) is broken out here, so the panel can show it.
      assistant: {
        daily: { used: assistantDay.used, reserved: assistantDay.reserved },
        weekly: { used: assistantWeek.used, reserved: assistantWeek.reserved },
      },
    };
  }

  /** Settled and reserved tokens of one system-usage category, counted from an instant. */
  private categoryUsageSince(category: string, since: string): { used: number; reserved: number } {
    const used = this.db.prepare("SELECT COALESCE(SUM(total),0) total FROM system_usage_records WHERE category=? AND created_at>=?")
      .get(category, since) as { total: number };
    const reserved = this.db.prepare("SELECT COALESCE(SUM(amount),0) total FROM system_usage_reservations WHERE category=? AND created_at>=?")
      .get(category, since) as { total: number };
    return { used: Number(used.total), reserved: Number(reserved.total) };
  }

  assertSystemBudgetFence(category: string): void {
    if (!category.trim()) throw new Error("SYSTEM_BUDGET_CATEGORY_REQUIRED");
    const usage = this.getSystemBudgetUsage();
    if (usage.daily.used + usage.daily.reserved >= usage.daily.limit) throw new Error("SYSTEM_DAILY_BUDGET_EXHAUSTED");
    if (usage.weekly.used + usage.weekly.reserved >= usage.weekly.limit) throw new Error("SYSTEM_WEEKLY_BUDGET_EXHAUSTED");
  }

  reserveSystemUsage(input: { category: string; amount: number }): string {
    // Same deferred-write shape as reserveUsage, for the same reason: a journal entry written inside the
    // transaction is erased by the rollback that the refusal itself causes.
    let refusal: { reason: string; snapshot: Record<string, unknown> } | null = null;
    try {
      return this.transaction(() => {
        if (!input.category.trim() || input.category.length > 100) throw new Error("System usage category must be 1-100 characters.");
        if (!Number.isInteger(input.amount) || input.amount <= 0) throw new Error("System usage reservation must be positive.");
        try {
          this.assertSystemBudgetFence(input.category);
        } catch (error) {
          refusal = {
            reason: error instanceof Error ? error.message : String(error),
            snapshot: this.systemRefusalSnapshot(input.category, input.amount),
          };
          throw error;
        }
        const usage = this.getSystemBudgetUsage();
        if (usage.daily.used + usage.daily.reserved + input.amount > usage.daily.limit) {
          refusal = {
            reason: "SYSTEM_DAILY_BUDGET_EXHAUSTED",
            snapshot: this.systemRefusalSnapshot(input.category, input.amount),
          };
          throw new Error("SYSTEM_DAILY_BUDGET_EXHAUSTED");
        }
        if (usage.weekly.used + usage.weekly.reserved + input.amount > usage.weekly.limit) {
          refusal = {
            reason: "SYSTEM_WEEKLY_BUDGET_EXHAUSTED",
            snapshot: this.systemRefusalSnapshot(input.category, input.amount),
          };
          throw new Error("SYSTEM_WEEKLY_BUDGET_EXHAUSTED");
        }
        const id = randomUUID();
        this.db.prepare("INSERT INTO system_usage_reservations(id, category, amount, created_at) VALUES (?, ?, ?, ?)")
          .run(id, input.category, input.amount, new Date().toISOString());
        return id;
      });
    } catch (error) {
      if (refusal === null) throw error;
      const recorded = refusal as { reason: string; snapshot: Record<string, unknown> };
      this.appendBudgetJournal(REFUSAL_JOURNAL_KEY, {
        kind: "refusal",
        at: new Date().toISOString(),
        fence: "system_budget",
        category: input.category,
        amount: input.amount,
        reason: recorded.reason,
        ...recorded.snapshot,
        reproducibleFromRecord: true,
      }, REFUSAL_JOURNAL_LIMIT);
      throw error;
    }
  }

  settleSystemUsageReservation(
    id: string,
    record: Omit<SystemUsageRecord, "id"> | null,
    options: { missingUsageReason?: string; suppressBudgetFault?: boolean } = {},
  ): void {
    this.transaction(() => {
      const reservation = this.db.prepare("SELECT category FROM system_usage_reservations WHERE id=?").get(id) as { category: string } | undefined;
      if (!reservation) return;
      this.db.prepare("DELETE FROM system_usage_reservations WHERE id=?").run(id);
      if (!record) {
        // The assistant's calls are released without the fault: its budget is the shared one, and a failed
        // answer must not switch the Router off (project owner ruling of 2026-12-13).
        if (options.suppressBudgetFault && reservation.category === ASSISTANT_BUDGET_CATEGORY) return;
        // The caller names the mechanism when it knows it. The generic text made a Broker-side output cap
        // look like an upstream reporting problem, and because this fuse also switches persistentRouter off,
        // the plane stopped draining its queue with nothing in the artifact to say why.
        this.recordSystemBudgetFault(options.missingUsageReason
          ?? "Model usage was missing or invalid for a system coordination call.");
        return;
      }
      if (record.category !== reservation.category) throw new Error("System usage settlement category differs from its reservation.");
      this.db.prepare(`INSERT INTO system_usage_records(category, request_id, attempt, input, output, cache_read, cache_write, total, simulated, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(category, request_id, attempt) DO NOTHING`)
        .run(record.category, record.requestId, record.attempt, record.input, record.output, record.cacheRead, record.cacheWrite, record.total, record.simulated ? 1 : 0, record.createdAt);
      const usage = this.getSystemBudgetUsage();
      if (usage.daily.used > usage.daily.limit || usage.weekly.used > usage.weekly.limit) {
        this.recordSystemBudgetFault("Settled system usage exceeded its configured hard limit.");
      }
    });
  }

  releaseSystemUsageReservation(id: string): void {
    this.db.prepare("DELETE FROM system_usage_reservations WHERE id=?").run(id);
  }

  /**
   * The same point-in-time obligation the task fence carries: a system-budget refusal has to be reproducible
   * from what it leaves behind, including which reservations were standing at that moment. Collected inside
   * the transaction, written outside it.
   */
  private systemRefusalSnapshot(category: string, amount: number): Record<string, unknown> {
    const usage = this.getSystemBudgetUsage();
    const outstanding = this.db.prepare(
      "SELECT id, category, amount, created_at FROM system_usage_reservations WHERE category=? ORDER BY created_at, id",
    ).all(category) as Array<{ id: string; amount: number; created_at: string }>;
    return {
      daily: usage.daily,
      weekly: usage.weekly,
      categoryUsed: usage.byCategory[category] ?? 0,
      outstandingAtRefusal: outstanding.map((row) => ({
        id: row.id, amount: Number(row.amount), createdAt: row.created_at,
      })),
      arithmetic: `daily ${usage.daily.used} used + ${usage.daily.reserved} reserved + ${amount} asked = `
        + `${usage.daily.used + usage.daily.reserved + amount} against limit ${usage.daily.limit}`,
    };
  }

  listSystemUsageRecords(limit = 200): SystemUsageRecord[] {
    const rows = this.db.prepare("SELECT * FROM system_usage_records ORDER BY created_at DESC, id DESC LIMIT ?").all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id), category: String(row.category), requestId: String(row.request_id), attempt: Number(row.attempt),
      input: Number(row.input), output: Number(row.output), cacheRead: Number(row.cache_read), cacheWrite: Number(row.cache_write),
      total: Number(row.total), simulated: Number(row.simulated) === 1, createdAt: String(row.created_at),
    }));
  }

  recordSystemBudgetFault(reason: string): void {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE control_meta SET value=?, updated_at=? WHERE key='system_budget_last_error'")
      .run(reason.slice(0, 2000), now);
    this.db.prepare("INSERT INTO control_meta(key, value, updated_at) VALUES ('system_budget_last_error', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
      .run(reason.slice(0, 2000), now);
    this.setFeatureFlag("persistentRouter", false);
  }

  getSystemBudgetFault(): { reason: string; updatedAt: string } | null {
    const row = this.db.prepare("SELECT value, updated_at FROM control_meta WHERE key=?")
      .get("system_budget_last_error") as { value: string; updated_at: string } | undefined;
    return row ? { reason: row.value, updatedAt: row.updated_at } : null;
  }

  /**
   * Point-in-time budget ledger. Raised by CARD-BUDGET-LEDGER-NOT-POINT-IN-TIME and pre-approved 2026-12-02.
   *
   * The defect it closes: at candidate 13a190f a sealed ledger reported `chargedAgainstCeiling=134885` and a
   * refusal of 11,180 against a 150,000 ceiling - 146,065, which is below the ceiling it was refused for
   * crossing. The only reading the artifact supported was that reservations outstanding at the instant of
   * refusal were never captured, so nobody could tell from the evidence whether the fence was right. A refusal
   * has to be reproducible from the record it leaves behind, and this is the record.
   *
   * Two limits are stated rather than hidden. First, `usage_reservations` holds what is outstanding *now*: a
   * reservation settled or released before `asOf` is gone from that table, so the historical outstanding set at
   * an arbitrary past instant is reconstructable only from the refusal dumps below, which is exactly why every
   * refusal writes the complete set it saw. Second, calls the Broker capped never produced a usage event, so
   * their spend is real and unnumbered; they are listed as uncaptured with the observed character count and no
   * invented token figure.
   */
  getBudgetLedger(input: { asOf?: string; ticketId?: string; mandateId?: string | null } = {}): {
    at: string; asOf: string; scope: string; settled: Record<string, number>; reserved: Record<string, number>;
    outstanding: Array<{ id: string; role: string; amount: number; createdAt: string }>;
    roles: Record<string, { settled: number; reserved: number; ceiling: number; headroom: number }>;
    system: { daily: { used: number; reserved: number; limit: number }; weekly: { used: number; reserved: number; limit: number }; byCategory: Record<string, number> };
    refusals: Array<Record<string, unknown>>; uncapturedCalls: Array<Record<string, unknown>>;
    journalTruncated: { refusals: number; caps: number };
    historicalOutstandingReconstructable: false;
  } {
    const at = new Date().toISOString();
    const asOf = input.asOf ?? at;
    const clauses: string[] = ["created_at<=?"];
    const args: Array<string | number> = [asOf];
    if (input.mandateId) { clauses.push("mandate_id=?"); args.push(input.mandateId); }
    else if (input.ticketId) { clauses.push("ticket_id=?"); args.push(input.ticketId); }
    const where = clauses.join(" AND ");
    const settledRows = this.db.prepare(
      `SELECT role, COALESCE(SUM(total),0) total FROM usage_records WHERE ${where} GROUP BY role`,
    ).all(...args) as Array<{ role: string; total: number }>;
    const outstanding = this.db.prepare(
      `SELECT id, role, amount, created_at FROM usage_reservations WHERE ${where} ORDER BY created_at, id`,
    ).all(...args) as Array<{ id: string; role: string; amount: number; created_at: string }>;
    const settled: Record<string, number> = {};
    const reserved: Record<string, number> = {};
    for (const row of settledRows) settled[row.role] = Number(row.total);
    for (const row of outstanding) {
      reserved[row.role] = (reserved[row.role] ?? 0) + Number(row.amount);
    }
    const roles: Record<string, { settled: number; reserved: number; ceiling: number; headroom: number }> = {};
    for (const role of Object.keys({ ...settled, ...reserved, ...BUDGET_POLICY.roleReservations }) as BudgetRole[]) {
      const ceiling = BUDGET_POLICY.roleReservations[role];
      const s = settled[role] ?? 0;
      const r = reserved[role] ?? 0;
      roles[role] = { settled: s, reserved: r, ceiling, headroom: ceiling - s - r };
    }
    const systemUsage = this.getSystemBudgetUsage();
    return {
      at, asOf,
      scope: input.mandateId ? `mandate:${input.mandateId}` : input.ticketId ? `ticket:${input.ticketId}` : "all",
      settled, reserved,
      outstanding: outstanding.map((row) => ({ id: row.id, role: row.role, amount: Number(row.amount), createdAt: row.created_at })),
      roles,
      system: {
        daily: systemUsage.daily, weekly: systemUsage.weekly, byCategory: systemUsage.byCategory,
      },
      refusals: this.readBudgetJournal(REFUSAL_JOURNAL_KEY, asOf),
      uncapturedCalls: this.readBudgetJournal(CAP_JOURNAL_KEY, asOf),
      journalTruncated: {
        refusals: this.readBudgetJournalCount(REFUSAL_JOURNAL_KEY),
        caps: this.readBudgetJournalCount(CAP_JOURNAL_KEY),
      },
      historicalOutstandingReconstructable: false,
    };
  }

  /** Read a bounded append-only budget journal, newest first, optionally limited to an instant. */
  private readBudgetJournal(key: string, asOf?: string): Array<Record<string, unknown>> {
    const row = this.db.prepare("SELECT value FROM control_meta WHERE key=?").get(key) as { value: string } | undefined;
    if (!row) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      return [{ corrupt: true, note: "journal entry could not be parsed; nothing was silently dropped" }];
    }
    const entries = Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
    return asOf ? entries.filter((entry) => String(entry.at ?? "") <= asOf) : entries;
  }

  private readBudgetJournalCount(key: string): number {
    const row = this.db.prepare("SELECT value FROM control_meta WHERE key=?").get(key) as { value: string } | undefined;
    if (!row) return 0;
    try {
      const parsed = JSON.parse(row.value);
      return Array.isArray(parsed) ? Number(parsed.length) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Append to a budget journal, newest first, bounded. Writes happen after a transaction has unwound, because
   * the whole point of these records is to survive the rollback that erases everything else the refused
   * attempt touched. Overflow counts are kept in a sibling key so a bounded list never reads as complete.
   */
  private appendBudgetJournal(key: string, entry: Record<string, unknown>, limit: number): void {
    const existing = this.readBudgetJournal(key);
    const next = [entry, ...existing].slice(0, limit);
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO control_meta(key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run(key, JSON.stringify(next), now);
    if (existing.length >= limit) {
      const droppedKey = `${key}_dropped`;
      const row = this.db.prepare("SELECT value FROM control_meta WHERE key=?").get(droppedKey) as { value: string } | undefined;
      this.db.prepare(`INSERT INTO control_meta(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
        .run(droppedKey, String((Number(row?.value ?? "0") || 0) + 1), now);
    }
  }

  /**
   * A capped call is spend that left the account and never produced a usage event. It is recorded with what was
   * actually observed - allowance granted, characters seen, why the stream ended - and explicitly not with a
   * token figure, because inventing one is what this ledger forbids.
   */
  recordUncapturedCall(entry: {
    role: string; category?: string | null; ticketId?: string | null; requestId: string;
    outputAllowance: number | null; charactersObserved: number | null; capReason: string | null;
    usageRejection: string | null; at?: string;
  }): void {
    this.appendBudgetJournal(CAP_JOURNAL_KEY, {
      kind: "uncaptured_call",
      at: entry.at ?? new Date().toISOString(),
      role: entry.role,
      category: entry.category ?? null,
      ticketId: entry.ticketId ?? null,
      requestId: entry.requestId,
      outputAllowanceTokens: entry.outputAllowance,
      charactersObserved: entry.charactersObserved,
      capReason: entry.capReason,
      usageRejection: entry.usageRejection,
      tokens: null,
      captured: false,
      note: "The upstream emits usage only with its final chunk, so a capped stream has no token figure to record.",
    }, CAP_JOURNAL_LIMIT);
  }

  recordCheckRun(run: CheckRun): void {
    this.db.prepare(`INSERT INTO check_runs(id, ticket_id, assignment_id, final_head, final_tree, command_id, status, exit_code, log_path, log_sha256, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(run.id, run.ticketId, run.assignmentId, run.finalHead, run.finalTree, run.commandId, run.status, run.exitCode, run.logPath, run.logSha256, run.startedAt, run.endedAt);
  }
  listCheckRuns(ticketId: string, finalHead?: string): CheckRun[] {
    const rows = finalHead
      ? this.db.prepare("SELECT * FROM check_runs WHERE ticket_id=? AND final_head=? ORDER BY started_at").all(ticketId, finalHead)
      : this.db.prepare("SELECT * FROM check_runs WHERE ticket_id=? ORDER BY started_at").all(ticketId);
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id), ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id),
      finalHead: String(row.final_head), finalTree: String(row.final_tree), commandId: String(row.command_id),
      status: String(row.status) as CheckRun["status"], exitCode: row.exit_code === null ? null : Number(row.exit_code),
      logPath: String(row.log_path), logSha256: String(row.log_sha256), startedAt: String(row.started_at), endedAt: String(row.ended_at),
    }));
  }
  recordEvidence(record: EvidenceRecord): void {
    this.db.prepare(`INSERT INTO evidence(id, ticket_id, kind, path, sha256, final_head, final_tree, check_run_id, valid, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET valid=excluded.valid`)
      .run(record.id, record.ticketId, record.kind, record.path, record.sha256, record.finalHead, record.finalTree, record.checkRunId, record.valid ? 1 : 0, record.createdAt);
  }
  listEvidence(ticketId: string): EvidenceRecord[] {
    const rows = this.db.prepare("SELECT * FROM evidence WHERE ticket_id=? ORDER BY created_at").all(ticketId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id), ticketId: String(row.ticket_id), kind: String(row.kind), path: String(row.path), sha256: String(row.sha256),
      finalHead: row.final_head ? String(row.final_head) : null, finalTree: row.final_tree ? String(row.final_tree) : null,
      checkRunId: row.check_run_id ? String(row.check_run_id) : null, valid: Number(row.valid) === 1, createdAt: String(row.created_at),
    }));
  }
  invalidateEvidence(ticketId: string): void {
    this.transaction(() => {
      this.invalidateEvidenceRecords(ticketId);
    });
  }
  private invalidateEvidenceRecords(ticketId: string): void {
    this.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    this.db.prepare("UPDATE review_reports SET valid=0 WHERE ticket_id=?").run(ticketId);
  }
  saveReviewReport(report: ReviewerReport): void {
    this.db.prepare("INSERT INTO review_reports(id, ticket_id, final_head, final_tree, report_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), report.ticketId, report.finalHead, report.finalTree, JSON.stringify(report), new Date().toISOString());
  }
  getReviewReport(ticketId: string): ReviewerReport | null {
    const row = this.db.prepare("SELECT report_json FROM review_reports WHERE ticket_id=? AND valid=1 ORDER BY created_at DESC LIMIT 1").get(ticketId) as { report_json: string } | undefined;
    return row ? JSON.parse(row.report_json) as ReviewerReport : null;
  }
  acquireLease(name: string, ownerId: string, ttlMs = 15000): void {
    this.transaction(() => {
      const now = Date.now();
      const row = this.db.prepare("SELECT owner_id, generation, expires_at FROM leases WHERE name=?").get(name) as { owner_id: string; generation: number; expires_at: string } | undefined;
      if (row && row.owner_id !== ownerId && Date.parse(row.expires_at) > now) throw new Error("Another control-plane instance holds the database lease.");
      const generation = row ? Number(row.generation) + 1 : 1;
      this.db.prepare(`INSERT INTO leases(name, owner_id, generation, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET owner_id=excluded.owner_id, generation=excluded.generation, expires_at=excluded.expires_at`)
        .run(name, ownerId, generation, new Date(now + ttlMs).toISOString());
    });
  }
  releaseLease(name: string, ownerId: string): void {
    this.db.prepare("DELETE FROM leases WHERE name=? AND owner_id=?").run(name, ownerId);
  }
  interruptActive(): void {
    this.transaction(() => {
      const rows = this.db.prepare(`SELECT id, state FROM tasks WHERE state IN (${ACTIVE.map(() => "?").join(",")})`).all(...ACTIVE) as unknown as Array<{ id: string; state: TicketState }>;
      const now = new Date().toISOString();
      this.db.prepare("UPDATE budget_segments SET ended_at=heartbeat_at, end_reason='control_restart_conservative_close' WHERE ended_at IS NULL").run();
      this.db.prepare(`UPDATE background_jobs SET state='FAILED', error=?, ended_at=?, updated_at=?
        WHERE state IN ('QUEUED','RUNNING')`)
        .run("Control plane restarted while the Job outcome was unknown; it was not replayed automatically.", now, now);
      this.db.prepare(`UPDATE agent_nodes SET state='INTERRUPTED', error=?, updated_at=?
        WHERE state IN ('STARTING','RUNNING','WAITING_CHILD')`)
        .run("Control plane restarted; reconcile the AgentNode before reusing its slot.", now);
      this.db.prepare(`UPDATE team_plans SET state='INTERRUPTED', updated_at=?
        WHERE state IN ('ACTIVE','READY_FOR_FINALIZATION')`).run(now);
      this.db.prepare(`UPDATE team_steps SET state='INTERRUPTED', error=?, updated_at=?
        WHERE state IN ('PLANNED','WAITING_DEPENDENCY','READY','RUNNING')`)
        .run("Control plane restarted; TeamStep outcome was not replayed automatically.", now);
      this.db.prepare(`UPDATE executor_runs SET state='INTERRUPTED', error=?, updated_at=?
        WHERE state='RUNNING'`)
        .run("Control plane restarted; ExecutorRun outcome is UNKNOWN and was not replayed.", now);
      for (const row of rows) {
        const finalizing = row.state === "VERIFYING" || row.state === "REVIEWING";
        const state = finalizing ? "FAILED" : "INTERRUPTED";
        const reason = finalizing
          ? "Finalization was interrupted; evidence was invalidated and no verification or review operation was replayed."
          : "Control plane restarted; unknown effects were not replayed.";
        this.updateTask(row.id, { state, activeAssignmentId: null, failureReason: reason });
        this.db.prepare(`UPDATE assignments SET state=?, updated_at=? WHERE ticket_id=? AND state IN (${ACTIVE.map(() => "?").join(",")})`)
          .run(state, now, row.id, ...ACTIVE);
        if (finalizing) this.invalidateEvidenceRecords(row.id);
        this.appendEvent(row.id, { type: finalizing ? "finalization_interrupted" : "interrupted", level: "warn", message: finalizing ? reason : "Execution interrupted; budgets preserved and no action replayed." });
      }
      // Older failure paths could clear the Ticket before closing its Assignment. Recover that orphan without replaying it.
      this.db.prepare(`UPDATE assignments SET state=(SELECT state FROM tasks WHERE tasks.id=assignments.ticket_id), updated_at=?
        WHERE state IN ('PREPARING','RUNNING','WAITING_USER','VERIFYING','REVIEWING')
        AND ticket_id IN (SELECT id FROM tasks WHERE state IN ('FAILED','CANCELLED','BUDGET_EXHAUSTED','BUDGET_UNMETERED') AND active_assignment_id IS NULL)`)
        .run(now);
    });
  }

  getEvent(ticketId: string, seq: number): TaskEvent | null {
    const row = this.db.prepare("SELECT * FROM task_events WHERE ticket_id=? AND seq=?").get(ticketId, seq) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      seq: Number(row.seq), ticketId: String(row.ticket_id), type: String(row.type),
      level: String(row.level) as TaskEvent["level"], message: String(row.message),
      ...(row.data_json ? { data: JSON.parse(String(row.data_json)) as Record<string, unknown> } : {}),
      createdAt: String(row.created_at),
    };
  }

  getEvidenceById(id: string): EvidenceRecord | null {
    const row = this.db.prepare("SELECT * FROM evidence WHERE id=?").get(id) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id), ticketId: String(row.ticket_id), kind: String(row.kind), path: String(row.path),
      sha256: String(row.sha256), finalHead: row.final_head ? String(row.final_head) : null,
      finalTree: row.final_tree ? String(row.final_tree) : null, checkRunId: row.check_run_id ? String(row.check_run_id) : null,
      valid: Number(row.valid) === 1, createdAt: String(row.created_at),
    };
  }

  getCheckRunById(id: string): CheckRun | null {
    const row = this.db.prepare("SELECT * FROM check_runs WHERE id=?").get(id) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id), ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id),
      finalHead: String(row.final_head), finalTree: String(row.final_tree), commandId: String(row.command_id),
      status: String(row.status) as CheckRun["status"], exitCode: row.exit_code === null ? null : Number(row.exit_code),
      logPath: String(row.log_path), logSha256: String(row.log_sha256), startedAt: String(row.started_at), endedAt: String(row.ended_at),
    };
  }

  private memoryFromRow(row: Record<string, unknown>): MemoryRef {
    return {
      id: String(row.id), schemaVersion: "0.1", projectId: String(row.project_id),
      ticketId: row.ticket_id ? String(row.ticket_id) : null, threadId: row.thread_id ? String(row.thread_id) : null,
      actor: String(row.actor) as MemoryActorRole, dataCategory: String(row.data_category) as MemoryDataCategory,
      summary: String(row.summary), chain: JSON.parse(String(row.chain_json)) as MemoryChainStep[],
      objectDigest: String(row.object_digest), createdAt: String(row.created_at),
    };
  }

  createMemoryRef(input: Omit<MemoryRef, "id" | "schemaVersion" | "objectDigest" | "createdAt">): MemoryRef {
    return this.transaction(() => {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.projectId)) throw new Error("Memory project ID is invalid.");
      if (input.chain.length < 1 || input.chain.length > 1000) throw new Error("Memory chain must contain 1 to 1000 steps.");
      const seen = new Set<string>();
      for (const [index, step] of input.chain.entries()) {
        const expectedSequence = index + 1;
        if (step.sequence !== expectedSequence) throw new Error(`Memory chain sequence must be contiguous at step ${expectedSequence}.`);
        if (!["ticket", "event", "evidence", "check_run", "review_report"].includes(step.type)) throw new Error("Memory chain object type is invalid.");
        if (!step.id.trim() || !/^[a-f0-9]{64}$/.test(step.digest)) throw new Error("Memory chain step requires an ID and SHA-256 digest.");
        const key = `${step.type}:${step.id}`;
        if (seen.has(key)) throw new Error(`Duplicate memory chain node: ${key}`);
        seen.add(key);
      }
      const objectDigest = sha256(canonicalJson(input.chain));
      const existing = this.db.prepare("SELECT * FROM memory_refs WHERE object_digest=?").get(objectDigest) as unknown as Record<string, unknown> | undefined;
      if (existing) return this.memoryFromRow(existing);
      const now = new Date().toISOString();
      const id = `MEM-${randomUUID()}`;
      this.db.prepare(`INSERT INTO memory_refs(id, project_id, ticket_id, thread_id, actor, data_category, summary, chain_json, object_digest, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.projectId, input.ticketId, input.threadId, input.actor, input.dataCategory,
          input.summary.slice(0, 4000), JSON.stringify(input.chain), objectDigest, now);
      if (input.ticketId) this.appendEvent(input.ticketId, {
        type: "memory_ref_created", message: "A durable Chain-of-Recall object was indexed.",
        data: { refId: id, objectDigest, chainLength: input.chain.length },
      });
      return { id, schemaVersion: "0.1", projectId: input.projectId, ticketId: input.ticketId,
        threadId: input.threadId, actor: input.actor, dataCategory: input.dataCategory, summary: input.summary,
        chain: input.chain, objectDigest, createdAt: now };
    });
  }

  getMemoryRef(id: string): MemoryRef | null {
    const row = this.db.prepare("SELECT * FROM memory_refs WHERE id=?").get(id) as unknown as Record<string, unknown> | undefined;
    return row ? this.memoryFromRow(row) : null;
  }

  listMemoryRefs(scope: MemoryRecallScope): MemoryRef[] {
    // "user" is the global scope: every project at once, and only the Administrator may ask for it. It leaves
    // out the project filter; the actor allowlist, the limit and the category rules below are unchanged.
    const global = scope.scope === "user";
    if (!global && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(scope.projectId)) return [];
    if (!["Administrator", "Router", "Worker", "Reviewer", "Watchdog"].includes(scope.actor)) return [];
    if (global && scope.actor !== "Administrator") return [];
    const limit = Math.max(1, Math.min(500, scope.limit ?? 50));
    const conditions: string[] = [];
    const args: SQLInputValue[] = [];
    if (!global) {
      conditions.push("project_id=?");
      args.push(scope.projectId);
    }
    if (scope.ticketId) {
      conditions.push("ticket_id=?");
      args.push(scope.ticketId);
    }
    const rows = this.db.prepare(`SELECT * FROM memory_refs${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, limit) as unknown as Array<Record<string, unknown>>;
    const allowedByActor: Record<MemoryActorRole, MemoryDataCategory[]> = {
      Administrator: ["task", "evidence", "review", "incident"],
      Router: ["task", "review"],
      Worker: ["task", "evidence"],
      Reviewer: ["task", "evidence", "review"],
      Watchdog: ["incident", "evidence", "review"],
    };
    const allowed = new Set(allowedByActor[scope.actor]);
    return rows.map((row) => this.memoryFromRow(row)).filter((ref) => {
      if (!allowed.has(ref.dataCategory)) return false;
      if (scope.dataCategory && ref.dataCategory !== scope.dataCategory) return false;
      if (scope.threadId && ref.threadId !== scope.threadId) return false;
      if (!scope.ticketId && ref.ticketId && scope.actor !== "Administrator") {
        return ref.ticketId === scope.ticketId;
      }
      return true;
    });
  }

  /**
   * The assistant's project brief: one read-only aggregation over this database, with no model call. It lists
   * the tickets that are not finished yet, the approvals and answers waiting for a person, the latest checks,
   * reviews and deliveries, and the incidents that are still open.
   *
   * With a project id everything is narrowed to that project. Without one (null) the brief covers every
   * project, because the registered projects are not recorded in this database: the caller passes their
   * policy in, and the brief keeps the part that belongs to the project it was asked about.
   *
   * An artifact link is the Panel route that serves one valid piece of evidence of a delivered ticket.
   */
  getProjectBrief(projectId: string | null, policy: ReadonlyArray<ProjectBrief["policy"][number]>): ProjectBrief {
    const generatedAt = new Date().toISOString();
    const scope = projectId === null ? "" : " AND t.project_id=?";
    const args: SQLInputValue[] = projectId === null ? [] : [projectId];
    const titleOf = "(SELECT title FROM threads WHERE ticket_id=t.id ORDER BY created_at LIMIT 1)";
    const open = this.db.prepare(`SELECT t.id, t.request_text, t.state, ${titleOf} AS title FROM tasks t
      WHERE t.state NOT IN (${TERMINAL_TICKET_STATES.map(() => "?").join(",")})${scope} ORDER BY t.updated_at DESC LIMIT 500`)
      .all(...TERMINAL_TICKET_STATES, ...args) as unknown as Array<{ id: string; request_text: string; state: TicketState; title: string | null }>;
    const pending = this.db.prepare(`SELECT p.id, p.ticket_id, p.tool_name, p.summary FROM pending_actions p
      JOIN tasks t ON t.id=p.ticket_id WHERE p.state='PENDING'${scope} ORDER BY p.created_at LIMIT 20`).all(...args) as unknown as Array<{
      id: string; ticket_id: string; tool_name: string; summary: string;
    }>;
    const checks = this.db.prepare(`SELECT c.ticket_id, c.id, c.status, c.started_at FROM check_runs c
      JOIN tasks t ON t.id=c.ticket_id WHERE 1=1${scope} ORDER BY c.started_at DESC LIMIT 20`).all(...args) as unknown as Array<{
      ticket_id: string; id: string; status: string; started_at: string;
    }>;
    // Only the newest valid report of each ticket counts, whatever head it was written for.
    const reviews = this.db.prepare(`SELECT r.ticket_id, r.report_json FROM review_reports r
      JOIN tasks t ON t.id=r.ticket_id
      WHERE r.valid=1 AND r.created_at=(SELECT MAX(r2.created_at) FROM review_reports r2 WHERE r2.ticket_id=r.ticket_id AND r2.valid=1)${scope}
      ORDER BY r.created_at DESC LIMIT 20`).all(...args) as unknown as Array<{ ticket_id: string; report_json: string }>;
    const deliveredRows = this.db.prepare(`SELECT t.id, t.request_text, t.updated_at, ${titleOf} AS title,
      (SELECT e.created_at FROM task_events e WHERE e.ticket_id=t.id AND e.type='delivered' ORDER BY e.seq DESC LIMIT 1) AS delivered_at
      FROM tasks t WHERE t.state='DELIVERED'${scope} ORDER BY t.updated_at DESC LIMIT 20`).all(...args) as unknown as Array<{
      id: string; request_text: string; updated_at: string; title: string | null; delivered_at: string | null;
    }>;
    const evidenceIds = this.db.prepare("SELECT id FROM evidence WHERE ticket_id=? AND valid=1 ORDER BY created_at LIMIT 5");
    const incidents = this.db.prepare(`SELECT i.id, i.severity, i.summary FROM incidents i
      JOIN tasks t ON t.id=i.ticket_id WHERE i.status='OPEN'${scope}
      ORDER BY CASE i.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, i.created_at DESC LIMIT 20`).all(...args) as unknown as Array<{
      id: string; severity: string; summary: string;
    }>;
    return {
      projectId,
      generatedAt,
      activeTickets: open.slice(0, 100).map((row) => ({ ticketId: row.id, title: (row.title ?? row.request_text).slice(0, 200), state: row.state })),
      awaitingConfirmation: open.filter((row) => row.state === "AWAITING_CONFIRMATION").length,
      needsClarification: open.filter((row) => row.state === "NEEDS_CLARIFICATION").length,
      pendingActions: pending.map((row) => ({ id: row.id, ticketId: row.ticket_id, toolName: row.tool_name, summary: row.summary.slice(0, 300) })),
      recentCheckRuns: checks.map((row) => ({ ticketId: row.ticket_id, checkId: row.id, status: row.status, createdAt: row.started_at })),
      recentReviews: reviews.map((row) => ({
        ticketId: row.ticket_id, verdict: String((JSON.parse(row.report_json) as { overall?: unknown }).overall ?? ""),
      })),
      delivered: deliveredRows.map((row) => ({
        ticketId: row.id,
        title: (row.title ?? row.request_text).slice(0, 200),
        deliveredAt: row.delivered_at ?? row.updated_at,
        artifactLinks: (evidenceIds.all(row.id) as unknown as Array<{ id: string }>).map((item) => `/api/tasks/${row.id}/evidence/${item.id}`),
      })),
      policy: policy
        .filter((entry) => projectId === null || entry.projectId === projectId)
        .map((entry) => ({ projectId: entry.projectId, allowedRoots: [...entry.allowedRoots], commandIds: [...entry.commandIds] })),
      openIncidents: incidents.map((row) => ({ id: row.id, severity: row.severity, summary: row.summary.slice(0, 300) })),
    };
  }
  private incidentFromRow(row: Record<string, unknown>): Incident {
    return {
      id: String(row.id), schemaVersion: "0.1", ticketId: String(row.ticket_id),
      kind: String(row.kind) as IncidentKind, severity: String(row.severity) as IncidentSeverity,
      summary: String(row.summary), evidenceRefId: row.evidence_ref_id ? String(row.evidence_ref_id) : null,
      status: String(row.status) as IncidentStatus, safePaused: Number(row.safe_paused) === 1,
      snapshotDigest: String(row.snapshot_digest), createdAt: String(row.created_at),
      acknowledgedAt: row.acknowledged_at ? String(row.acknowledged_at) : null,
      acknowledgedBy: row.acknowledged_by ? String(row.acknowledged_by) : null,
    };
  }

  private compactionFromRow(row: Record<string, unknown>): MemoryCompaction {
    return {
      id: String(row.id), schemaVersion: "0.1", projectId: String(row.project_id), ticketId: String(row.ticket_id),
      fromCursor: Number(row.from_cursor), throughSeq: Number(row.through_seq), nextCursor: Number(row.next_cursor),
      summary: String(row.summary), summarySha256: String(row.summary_sha256),
      sourceRefId: row.source_ref_id ? String(row.source_ref_id) : null,
      usageRequestId: String(row.usage_request_id), usageAttempt: Number(row.usage_attempt),
      inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens), totalTokens: Number(row.total_tokens),
      model: String(row.model), createdAt: String(row.created_at),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      revokedBy: row.revoked_by ? String(row.revoked_by) : null,
    };
  }

  /**
   * The first event sequence that no summary covers. Read only from durable rows, so reopening a
   * database reproduces the same cursor: that is the recovery half of gate S31. Consumers must select
   * events with seq >= this value; a strict greater-than would silently drop one event per compaction.
   */
  compactionCursor(ticketId: string): number {
    const row = this.db.prepare(
      "SELECT next_cursor FROM memory_compactions WHERE ticket_id=? AND revoked_at IS NULL ORDER BY through_seq DESC LIMIT 1",
    ).get(ticketId) as { next_cursor: number } | undefined;
    return row ? Number(row.next_cursor) : 0;
  }

  /** The events a compaction would cover: everything after the current cursor, capped for one pass. */
  planCompaction(ticketId: string, options: { maxEvents?: number } = {}): CompactionPlan {
    const task = this.getTask(ticketId);
    const maxEvents = Math.max(1, Math.min(1_000, options.maxEvents ?? 200));
    const fromCursor = this.compactionCursor(ticketId);
    const events = this.listEvents(ticketId)
      .filter((event) => event.seq >= fromCursor)
      .slice(0, maxEvents);
    const throughSeq = events.length > 0 ? Number(events[events.length - 1]?.seq ?? fromCursor) : fromCursor;
    return {
      ticketId,
      projectId: task.projectId,
      fromCursor,
      throughSeq,
      eventCount: events.length,
      events: events.map((event) => ({ seq: event.seq, type: event.type, at: event.createdAt })),
    };
  }

  /**
   * Records a produced summary and accounts its tokens. The cost goes through the same reserve and
   * settle fence as any other model call, and the usage request identity is derived from the range, so
   * replaying a compaction cannot inflate the budget while a different payload for the same identity is
   * rejected rather than silently accepted.
   */
  recordCompaction(input: {
    ticketId: string;
    summary: string;
    sourceRefId?: string | null;
    fromCursor: number;
    throughSeq: number;
    inputTokens: number;
    outputTokens: number;
    model: string;
    attempt?: number;
  }): MemoryCompaction {
    return this.transaction(() => {
      const task = this.getTask(input.ticketId);
      if (!task.projectId) throw new Error("Compaction requires a project-bound Ticket.");
      if (!input.summary.trim()) throw new Error("Compaction summary cannot be empty.");
      if (input.summary.length > 8_000) throw new Error("Compaction summary exceeds 8000 characters.");
      const highest = this.db.prepare("SELECT MAX(seq) AS max_seq FROM task_events WHERE ticket_id=?")
        .get(input.ticketId) as { max_seq: number | null } | undefined;
      const highestSeq = Number(highest?.max_seq ?? 0);
      const requestId = `compaction-${input.ticketId}-${input.throughSeq}`;
      const priorRow = this.db.prepare("SELECT * FROM memory_compactions WHERE ticket_id=? AND through_seq=?")
        .get(input.ticketId, input.throughSeq) as unknown as Record<string, unknown> | undefined;
      if (priorRow) {
        // A retry of a range that was already recorded is idempotent and must be checked before the
        // cursor rule, otherwise the recovery path fails with "stale cursor" instead of returning the
        // row it is trying to recreate. A different payload for the same range is still refused.
        const prior = this.compactionFromRow(priorRow);
        if (prior.summarySha256 !== sha256(canonicalJson(input.summary)) || prior.usageRequestId !== requestId) {
          throw new Error("COMPACTION_CONFLICT: a different summary is already recorded for this range.");
        }
        return prior;
      }
      const currentCursor = this.compactionCursor(input.ticketId);
      if (input.fromCursor !== currentCursor) {
        throw new Error(`Compaction cursor is stale: expected ${currentCursor}, received ${input.fromCursor}.`);
      }
      if (!Number.isInteger(input.throughSeq) || input.throughSeq < input.fromCursor || input.throughSeq > highestSeq) {
        throw new Error(`Compaction through_seq ${input.throughSeq} is outside the durable event range 0..${highestSeq}.`);
      }
      if (!Number.isInteger(input.inputTokens) || !Number.isInteger(input.outputTokens)
        || input.inputTokens < 0 || input.outputTokens < 0) {
        throw new Error("Compaction token counts must be non-negative integers.");
      }
      const total = input.inputTokens + input.outputTokens;
      if (total <= 0) throw new Error("Compaction must account at least one token.");
      if (!input.model.trim()) throw new Error("Compaction requires the model that produced the summary.");
      if (input.sourceRefId) {
        const ref = this.getMemoryRef(input.sourceRefId);
        if (!ref || ref.projectId !== task.projectId) throw new Error("Compaction source ref is not in this project.");
      }
      const mandateId = task.mandate?.mandateId ?? null;
      const attempt = input.attempt ?? 1;
      const reservationId = this.reserveUsage({ ticketId: input.ticketId, mandateId, role: "Worker", amount: total });
      try {
        this.settleUsageReservation(reservationId, {
          role: "Worker",
          ticketId: input.ticketId,
          mandateId,
          assignmentId: task.activeAssignmentId ?? null,
          requestId,
          attempt,
          input: input.inputTokens,
          output: input.outputTokens,
          cacheRead: 0,
          cacheWrite: 0,
          total,
          simulated: false,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        // The reservation must not outlive a rejected settlement.
        this.settleUsageReservation(reservationId, null);
        throw error;
      }
      const id = `CMP-${randomUUID()}`;
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO memory_compactions(id, project_id, ticket_id, from_cursor, through_seq, next_cursor,
          summary, summary_sha256, source_ref_id, usage_request_id, usage_attempt, input_tokens, output_tokens,
          total_tokens, model, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, task.projectId, input.ticketId, input.fromCursor, input.throughSeq, input.throughSeq + 1,
          input.summary, sha256(canonicalJson(input.summary)), input.sourceRefId ?? null, requestId, attempt,
          input.inputTokens, input.outputTokens, total, input.model, now);
      this.appendEvent(input.ticketId, {
        type: "memory_compacted",
        message: `Working memory compacted through event ${input.throughSeq}.`,
        data: { compactionId: id, fromCursor: input.fromCursor, throughSeq: input.throughSeq, totalTokens: total, requestId },
      });
      const row = this.db.prepare("SELECT * FROM memory_compactions WHERE id=?").get(id) as unknown as Record<string, unknown>;
      return this.compactionFromRow(row);
    });
  }

  listCompactions(ticketId: string, options: { includeRevoked?: boolean } = {}): MemoryCompaction[] {
    const rows = (options.includeRevoked
      ? this.db.prepare("SELECT * FROM memory_compactions WHERE ticket_id=? ORDER BY through_seq DESC").all(ticketId)
      : this.db.prepare("SELECT * FROM memory_compactions WHERE ticket_id=? AND revoked_at IS NULL ORDER BY through_seq DESC").all(ticketId)
    ) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.compactionFromRow(row));
  }

  /** A bad summary is invalidated, never rewritten: the row stays for the audit trail. */
  revokeCompaction(id: string, actor: string): MemoryCompaction | null {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM memory_compactions WHERE id=?").get(id) as unknown as Record<string, unknown> | undefined;
      if (!row) return null;
      const existing = this.compactionFromRow(row);
      if (existing.revokedAt) return existing;
      if (!actor.trim()) throw new Error("Revoking a compaction requires an actor.");
      this.db.prepare("UPDATE memory_compactions SET revoked_at=?, revoked_by=? WHERE id=?")
        .run(new Date().toISOString(), actor, id);
      this.appendEvent(existing.ticketId, {
        type: "memory_compaction_revoked",
        message: `Compaction ${id} was revoked by ${actor}.`,
        data: { compactionId: id, revokedBy: actor },
      });
      const updated = this.db.prepare("SELECT * FROM memory_compactions WHERE id=?").get(id) as unknown as Record<string, unknown>;
      return this.compactionFromRow(updated);
    });
  }

  createIncident(input: {
    ticketId: string; kind: IncidentKind; severity: IncidentSeverity; summary: string;
    evidenceRefId?: string | null; safePaused: boolean; snapshotDigest: string;
  }): Incident {
    return this.transaction(() => {
      if (!/^[a-f0-9]{64}$/.test(input.snapshotDigest)) throw new Error("Incident snapshot digest must be SHA-256.");
      const existing = this.db.prepare("SELECT * FROM incidents WHERE kind=? AND ticket_id=? AND snapshot_digest=?")
        .get(input.kind, input.ticketId, input.snapshotDigest) as unknown as Record<string, unknown> | undefined;
      if (existing) return this.incidentFromRow(existing);
      const now = new Date().toISOString();
      const id = `INC-${randomUUID()}`;
      this.db.prepare(`INSERT INTO incidents(id, ticket_id, kind, severity, summary, evidence_ref_id, status, safe_paused, snapshot_digest, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`)
        .run(id, input.ticketId, input.kind, input.severity, input.summary.slice(0, 4000), input.evidenceRefId ?? null,
          input.safePaused ? 1 : 0, input.snapshotDigest, now);
      this.appendEvent(input.ticketId, {
        type: "watchdog_incident", level: "warn", message: `Watchdog incident: ${input.summary}`.slice(0, 500),
        data: { incidentId: id, kind: input.kind, severity: input.severity, safePaused: input.safePaused, snapshotDigest: input.snapshotDigest },
      });
      return this.incidentFromRow(this.db.prepare("SELECT * FROM incidents WHERE id=?").get(id) as unknown as Record<string, unknown>);
    });
  }

  listIncidents(input: { ticketId?: string; status?: IncidentStatus; limit?: number } = {}): Incident[] {
    const limit = Math.max(1, Math.min(500, input.limit ?? 100));
    const rows = (input.ticketId
      ? this.db.prepare("SELECT * FROM incidents WHERE ticket_id=? ORDER BY created_at DESC LIMIT ?").all(input.ticketId, limit)
      : input.status
        ? this.db.prepare("SELECT * FROM incidents WHERE status=? ORDER BY severity, created_at DESC LIMIT ?").all(input.status, limit)
        : this.db.prepare("SELECT * FROM incidents ORDER BY severity, created_at DESC LIMIT ?").all(limit)) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.incidentFromRow(row));
  }

  acknowledgeIncident(id: string, actor: string): Incident | null {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM incidents WHERE id=?").get(id) as unknown as Record<string, unknown> | undefined;
      if (!row) return null;
      if (String(row.status) !== "OPEN") return this.incidentFromRow(row);
      this.db.prepare("UPDATE incidents SET status='ACKNOWLEDGED', acknowledged_at=?, acknowledged_by=? WHERE id=?")
        .run(new Date().toISOString(), actor, id);
      return this.incidentFromRow(this.db.prepare("SELECT * FROM incidents WHERE id=?").get(id) as unknown as Record<string, unknown>);
    });
  }

  pauseTaskForWatchdog(ticketId: string): boolean {
    return this.transaction(() => {
      const task = this.getTask(ticketId);
      if (!ACTIVE.includes(task.state)) return false;
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE assignments SET state='STOPPED', updated_at=? WHERE ticket_id=? AND state IN (${ACTIVE.map(() => "?").join(",")})`)
        .run(now, ticketId, ...ACTIVE);
      this.updateTask(ticketId, { state: "PAUSED", activeAssignmentId: null, failureReason: "Safely paused by the read-only Watchdog." });
      this.appendEvent(ticketId, { type: "watchdog_paused", level: "warn", message: "Ticket paused; resume requires an administrator action." });
      return true;
    });
  }

  listActiveTicketIds(): string[] {
    return (this.db.prepare(`SELECT id FROM tasks WHERE state IN (${ACTIVE.map(() => "?").join(",")}) ORDER BY updated_at`).all(...ACTIVE) as unknown as Array<{ id: string }>)
      .map((row) => row.id);
  }

  private assistantSessionFromRow(row: Record<string, unknown>): AssistantSession {
    return {
      id: String(row.id), scope: String(row.scope) as AssistantSession["scope"],
      projectId: row.project_id ? String(row.project_id) : null, actor: String(row.actor),
      title: String(row.title), state: String(row.state) as AssistantSession["state"],
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private assistantMessageFromRow(row: Record<string, unknown>): AssistantMessage {
    return {
      id: String(row.id), sessionId: String(row.session_id), sequence: Number(row.sequence),
      role: String(row.role) as AssistantMessage["role"], kind: String(row.kind) as AssistantMessage["kind"],
      content: String(row.content), ticketId: row.ticket_id ? String(row.ticket_id) : null,
      contextDigest: String(row.context_digest), idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
      usage: row.usage_json ? JSON.parse(String(row.usage_json)) as AssistantMessage["usage"] : null,
      createdAt: String(row.created_at),
    };
  }

  /** The sessions of one actor, most recently used first. A CLOSED session is still listed, so what was said stays readable. */
  listAssistantSessions(actor: string): AssistantSession[] {
    const rows = this.db.prepare("SELECT * FROM assistant_sessions WHERE actor=? ORDER BY updated_at DESC, id").all(actor) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.assistantSessionFromRow(row));
  }

  /**
   * Opens a session. Which projects are registered is held in the settings file and not in this database, so the
   * caller passes the registered project IDs in, and a "project" session has to name one of them.
   *
   * The title stays empty until the first user message names the session (appendAssistantMessage).
   */
  openAssistantSession(input: {
    scope: AssistantSession["scope"]; projectId?: string | null; actor: string; registeredProjectIds: readonly string[];
  }): AssistantSession {
    return this.transaction(() => {
      if (!input.actor.trim()) throw new Error("Assistant session actor is required.");
      let projectId: string | null = null;
      if (input.scope === "project") {
        projectId = input.projectId ?? null;
        if (!projectId) throw new Error("Assistant project session requires a project.");
        if (!input.registeredProjectIds.includes(projectId)) throw new Error("Project is not registered.");
      } else if (input.projectId) {
        throw new Error("Assistant global session cannot name a project.");
      }
      const now = new Date().toISOString();
      const id = `ASM-${randomUUID()}`;
      this.db.prepare("INSERT INTO assistant_sessions(id, scope, project_id, actor, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, '', 'ACTIVE', ?, ?)")
        .run(id, input.scope, projectId, input.actor, now, now);
      return { id, scope: input.scope, projectId, actor: input.actor, title: "", state: "ACTIVE", createdAt: now, updatedAt: now };
    });
  }

  /** The session with this id when it belongs to this actor, and null when there is none. */
  getAssistantSession(id: string, actor: string): AssistantSession | null {
    const row = this.db.prepare("SELECT * FROM assistant_sessions WHERE id=? AND actor=?").get(id, actor) as unknown as Record<string, unknown> | undefined;
    return row ? this.assistantSessionFromRow(row) : null;
  }

  /** Closes a session of this actor so that no further message can be appended to it. Closing twice is harmless. */
  closeAssistantSession(id: string, actor: string): AssistantSession | null {
    return this.transaction(() => {
      const session = this.getAssistantSession(id, actor);
      if (!session) return null;
      if (session.state === "CLOSED") return session;
      const now = new Date().toISOString();
      this.db.prepare("UPDATE assistant_sessions SET state='CLOSED', updated_at=? WHERE id=?").run(now, id);
      return { ...session, state: "CLOSED", updatedAt: now };
    });
  }

  /**
   * Appends one message to a session of this actor and numbers it after the last message there.
   *
   * A message that carries an idempotency key is written once: sending the same key again returns the message
   * the first send wrote, and nothing is written a second time. A replay that differs from the first send is
   * refused, because one key cannot stand for two different messages. A message without a key is always new.
   *
   * The first user message names the session: its first 20 characters become the title, and later messages
   * do not change it.
   */
  appendAssistantMessage(input: {
    sessionId: string; actor: string; role: AssistantMessage["role"]; kind: AssistantMessage["kind"]; content: string;
    ticketId?: string | null; contextDigest: string; idempotencyKey?: string | null;
    usage?: AssistantMessage["usage"]; createdAt?: string;
  }): AssistantMessage {
    return this.transaction(() => {
      const session = this.getAssistantSession(input.sessionId, input.actor);
      if (!session) throw new Error(`Assistant session not found: ${input.sessionId}`);
      if (!["user", "assistant", "system"].includes(input.role)) throw new Error("Assistant message role is invalid.");
      if (!["text", "task_created", "follow_up", "brief", "error"].includes(input.kind)) throw new Error("Assistant message kind is invalid.");
      const content = input.content.trim();
      if (!content) throw new Error("Assistant message content is required.");
      if (content.length > 50_000) throw new Error("Assistant message content is too long.");
      if (!/^[a-f0-9]{64}$/.test(input.contextDigest)) throw new Error("Assistant message context digest must be SHA-256.");
      const idempotencyKey = input.idempotencyKey ?? null;
      if (idempotencyKey !== null && (!idempotencyKey || idempotencyKey.length > 300)) throw new Error("Assistant message idempotency key must be 1-300 characters.");
      const ticketId = input.ticketId ?? null;
      if (ticketId !== null) this.getTask(ticketId);
      if (idempotencyKey !== null) {
        const existing = this.db.prepare("SELECT * FROM assistant_messages WHERE session_id=? AND idempotency_key=?")
          .get(input.sessionId, idempotencyKey) as unknown as Record<string, unknown> | undefined;
        if (existing) {
          const same = String(existing.role) === input.role && String(existing.kind) === input.kind
            && String(existing.content) === content && (existing.ticket_id ? String(existing.ticket_id) : null) === ticketId
            && String(existing.context_digest) === input.contextDigest;
          if (!same) throw new Error("Assistant message idempotency key replay has different immutable inputs.");
          return this.assistantMessageFromRow(existing);
        }
      }
      if (session.state === "CLOSED") throw new Error(`Assistant session is closed: ${input.sessionId}`);
      const createdAt = input.createdAt ?? new Date().toISOString();
      const sequence = Number((this.db.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM assistant_messages WHERE session_id=?")
        .get(input.sessionId) as { sequence: number }).sequence);
      // Checked before the insert, so the message being written is not counted.
      const namesSession = input.role === "user"
        && !this.db.prepare("SELECT 1 FROM assistant_messages WHERE session_id=? AND role='user' LIMIT 1").get(input.sessionId);
      const id = `AMSG-${randomUUID()}`;
      this.db.prepare(`INSERT INTO assistant_messages(id, session_id, sequence, role, kind, content, ticket_id, context_digest, idempotency_key, usage_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.sessionId, sequence, input.role, input.kind, content, ticketId, input.contextDigest, idempotencyKey,
          input.usage ? JSON.stringify(input.usage) : null, createdAt);
      // Code points rather than UTF-16 units, so a character outside the basic plane is not cut in half.
      const title = namesSession ? Array.from(content).slice(0, 20).join("") : session.title;
      this.db.prepare("UPDATE assistant_sessions SET title=?, updated_at=? WHERE id=?").run(title, createdAt, input.sessionId);
      return this.assistantMessageFromRow(this.db.prepare("SELECT * FROM assistant_messages WHERE id=?").get(id) as unknown as Record<string, unknown>);
    });
  }

  /** The messages of one session of this actor, in the order they were appended. */
  listAssistantMessages(sessionId: string, actor: string): AssistantMessage[] {
    if (!this.getAssistantSession(sessionId, actor)) throw new Error(`Assistant session not found: ${sessionId}`);
    const rows = this.db.prepare("SELECT * FROM assistant_messages WHERE session_id=? ORDER BY sequence").all(sessionId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.assistantMessageFromRow(row));
  }

  private assistantPlanFromRow(row: Record<string, unknown>): AssistantPlan {
    return {
      id: String(row.id), sessionId: String(row.session_id), projectId: String(row.project_id),
      actor: String(row.actor), title: String(row.title), summary: String(row.summary),
      status: String(row.status) as AssistantPlanStatus,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private assistantPlanStepFromRow(row: Record<string, unknown>): AssistantPlanStep {
    let dependsOn: string[] = [];
    if (row.depends_on_json) {
      const parsed = JSON.parse(String(row.depends_on_json)) as unknown;
      if (Array.isArray(parsed)) dependsOn = parsed.filter((key): key is string => typeof key === "string");
    }
    return {
      id: String(row.id), planId: String(row.plan_id), seq: Number(row.seq), stepKey: String(row.step_key),
      title: String(row.title), instruction: String(row.instruction),
      purpose: String(row.purpose) as AssistantStepPurpose, dependsOn,
      status: String(row.status) as AssistantStepStatus,
      ticketId: row.ticket_id ? String(row.ticket_id) : null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private assistantPlanEventFromRow(row: Record<string, unknown>): AssistantPlanEvent {
    return {
      seq: Number(row.seq), planId: String(row.plan_id),
      stepId: row.step_id ? String(row.step_id) : null,
      ticketId: row.ticket_id ? String(row.ticket_id) : null,
      type: String(row.type), actor: String(row.actor), detail: String(row.detail),
      data: row.data_json ? JSON.parse(String(row.data_json)) as Record<string, unknown> : null,
      createdAt: String(row.created_at),
    };
  }

  private assertAssistantStepDependencies(steps: ReadonlyArray<{ stepKey: string; dependsOn: string[] }>): void {
    const byKey = new Map(steps.map((step) => [step.stepKey, step] as const));
    for (const step of steps) {
      for (const dependency of step.dependsOn) {
        if (dependency === step.stepKey) throw new Error(`Assistant plan step ${step.stepKey} cannot depend on itself.`);
        if (!byKey.has(dependency)) throw new Error(`Assistant plan step ${step.stepKey} depends on an unknown step: ${dependency}.`);
      }
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (key: string): void => {
      if (visited.has(key)) return;
      if (visiting.has(key)) throw new Error("Assistant plan step dependencies contain a cycle.");
      visiting.add(key);
      for (const dependency of byKey.get(key)?.dependsOn ?? []) visit(dependency);
      visiting.delete(key);
      visited.add(key);
    };
    for (const step of steps) visit(step.stepKey);
  }

  /**
   * Creates one plan and its PENDING steps in a single transaction, with the first event of its trail.
   * The caller owns the strict model-output validation; this method still refuses malformed steps, duplicate
   * keys, unknown or cyclic dependencies and out-of-range sizes so no route can write a broken plan.
   */
  createAssistantPlan(input: {
    sessionId: string; projectId: string; actor: string; title: string; summary: string;
    steps: ReadonlyArray<{
      stepKey: string; title: string; instruction: string; purpose: AssistantStepPurpose; dependsOn: string[];
    }>;
    /** P0-014: the persisted user message that produced this plan, when known. Replays reuse it. */
    sourceMessageId?: string | null;
    /** P0-014: the user's original text, stored verbatim (never the model summary). */
    originalRequest?: string | null;
  }): { plan: AssistantPlan; steps: AssistantPlanStep[] } {
    return this.transaction(() => {
      if (!this.getAssistantSession(input.sessionId, input.actor)) throw new Error(`Assistant session not found: ${input.sessionId}`);
      const projectId = input.projectId.trim();
      if (!projectId) throw new Error("Assistant plan requires a project.");
      // P0-014: a source message must exist, belong to this session and actor, or be refused.
      // assistant_messages has no actor column; the actor comes from its session.
      if (input.sourceMessageId) {
        const message = this.db.prepare(
          "SELECT m.id AS id, m.session_id AS session_id, m.role AS role, s.actor AS actor FROM assistant_messages m JOIN assistant_sessions s ON s.id = m.session_id WHERE m.id=?",
        ).get(input.sourceMessageId) as unknown as Record<string, unknown> | undefined;
        if (!message) throw new Error(`Source message not found: ${input.sourceMessageId}`);
        if (String(message.session_id) !== input.sessionId) throw new Error("Source message belongs to another session.");
        if (String(message.actor) !== input.actor) throw new Error("Source message belongs to another actor.");
        if (String(message.role) !== "user") throw new Error("Source message is not a user message.");
        // P0-014: replaying the same message returns the plan it already created.
        const existingItem = this.db.prepare(
          "SELECT * FROM work_items WHERE project_id=? AND origin_kind='assistant_plan' AND origin_key=?",
        ).get(projectId, input.sourceMessageId) as unknown as Record<string, unknown> | undefined;
        if (existingItem) {
          const revision = this.db.prepare(
            "SELECT * FROM work_item_revisions WHERE item_id=? AND plan_id IS NOT NULL ORDER BY revision DESC LIMIT 1",
          ).get(String(existingItem.id)) as unknown as Record<string, unknown> | undefined;
          if (revision) {
            const plan = this.getAssistantPlan(String(revision.plan_id));
            if (plan) return { plan, steps: this.listAssistantPlanSteps(plan.id) };
          }
        }
      }
      const title = input.title.trim();
      const summary = input.summary.trim();
      if (!title || title.length > 200) throw new Error("Assistant plan title must be 1-200 characters.");
      if (summary.length > 2000) throw new Error("Assistant plan summary must be at most 2000 characters.");
      if (input.steps.length < 1 || input.steps.length > 7) throw new Error("Assistant plan must contain 1-7 steps.");
      const seen = new Set<string>();
      const normalized = input.steps.map((step, index) => {
        const stepKey = step.stepKey.trim();
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(stepKey)) throw new Error(`Assistant plan step key is invalid: ${stepKey}`);
        if (seen.has(stepKey)) throw new Error(`Assistant plan step key is duplicated: ${stepKey}`);
        seen.add(stepKey);
        const stepTitle = step.title.trim();
        const instruction = step.instruction.trim();
        if (!stepTitle || stepTitle.length > 200) throw new Error(`Assistant plan step ${stepKey} title must be 1-200 characters.`);
        if (instruction.length < 8 || instruction.length > 2000) throw new Error(`Assistant plan step ${stepKey} instruction must be 8-2000 characters.`);
        if (!["implementation", "analysis", "verification"].includes(step.purpose)) throw new Error(`Assistant plan step ${stepKey} purpose is invalid.`);
        return { seq: index + 1, stepKey, title: stepTitle, instruction, purpose: step.purpose, dependsOn: [...new Set(step.dependsOn)] };
      });
      this.assertAssistantStepDependencies(normalized);
      const now = new Date().toISOString();
      const planId = `APL-${randomUUID()}`;
      this.db.prepare(`INSERT INTO assistant_plans(id, session_id, project_id, actor, title, summary, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`)
        .run(planId, input.sessionId, projectId, input.actor, title, summary, now, now);
      const steps: AssistantPlanStep[] = [];
      for (const step of normalized) {
        const id = `APS-${randomUUID()}`;
        this.db.prepare(`INSERT INTO assistant_plan_steps(id, plan_id, seq, step_key, title, instruction, purpose, depends_on_json, status, ticket_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, ?, ?)`)
          .run(id, planId, step.seq, step.stepKey, step.title, step.instruction, step.purpose, JSON.stringify(step.dependsOn), now, now);
        steps.push({
          id, planId, seq: step.seq, stepKey: step.stepKey, title: step.title, instruction: step.instruction,
          purpose: step.purpose, dependsOn: step.dependsOn, status: "PENDING", ticketId: null, createdAt: now, updatedAt: now,
        });
      }
      this.appendAssistantPlanEvent({
        planId, type: "plan_created", actor: input.actor,
        detail: `Plan created with ${steps.length} step(s).`,
        data: { projectId, stepKeys: steps.map((step) => step.stepKey) },
      });
      // P0-014: register the work item and its first confirmed revision in the same transaction.
      // The origin key prefers the persisted user message ID; the original request is the user's
      // own text, never the model-generated title or summary. The revision goal falls back to the
      // plan title when the model summary is empty.
      const originalRequest = input.originalRequest ?? null;
      this.registerWorkItem({
        projectId,
        originKind: "assistant_plan",
        originKey: input.sourceMessageId ?? planId,
        title: (originalRequest ?? title).slice(0, 200),
        originalRequest,
        ownerActor: input.actor,
        sourceMessageId: input.sourceMessageId ?? null,
        goal: summary || title,
        acceptance: steps.map((step) => step.title),
        planId,
      });
      // P0-018: the plan creation fact enters the unified work-item event stream in the same
      // transaction. The source id makes a replay idempotent.
      const planRevision = this.db.prepare(
        "SELECT item_id, revision FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1",
      ).get(planId) as unknown as { item_id: string; revision: number } | undefined;
      if (planRevision) {
        this.appendWorkItemEvent({
          itemId: planRevision.item_id, revision: planRevision.revision, kind: "plan_created",
          actor: input.actor, sourceKind: "plan", sourceId: `plan:${planId}:created`,
          payload: { planId, stepCount: steps.length },
        });
      }
      return {
        plan: { id: planId, sessionId: input.sessionId, projectId, actor: input.actor, title, summary, status: "ACTIVE", createdAt: now, updatedAt: now },
        steps,
      };
    });
  }

  /** P0-018: resolve the work item revision a plan belongs to, or null for legacy plans. */
  private workItemForPlan(planId: string): { itemId: string; revision: number } | null {
    const row = this.db.prepare(
      "SELECT item_id, revision FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1",
    ).get(planId) as unknown as { item_id: string; revision: number } | undefined;
    return row ? { itemId: String(row.item_id), revision: Number(row.revision) } : null;
  }

  /** One plan, optionally restricted to its owner. */
  getAssistantPlan(id: string, actor?: string): AssistantPlan | null {
    const row = actor === undefined
      ? this.db.prepare("SELECT * FROM assistant_plans WHERE id=?").get(id)
      : this.db.prepare("SELECT * FROM assistant_plans WHERE id=? AND actor=?").get(id, actor);
    return row ? this.assistantPlanFromRow(row as Record<string, unknown>) : null;
  }

  listAssistantPlans(actor: string, projectId?: string | null): AssistantPlan[] {
    const rows = projectId
      ? this.db.prepare("SELECT * FROM assistant_plans WHERE actor=? AND project_id=? ORDER BY created_at DESC, id").all(actor, projectId)
      : this.db.prepare("SELECT * FROM assistant_plans WHERE actor=? ORDER BY created_at DESC, id").all(actor);
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.assistantPlanFromRow(row));
  }

  /** Every ACTIVE plan, across actors, for the orchestrator's dispatch tick. */
  listActiveAssistantPlans(): AssistantPlan[] {
    const rows = this.db.prepare("SELECT * FROM assistant_plans WHERE status='ACTIVE' ORDER BY created_at, id").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.assistantPlanFromRow(row));
  }

  listAssistantPlanSteps(planId: string): AssistantPlanStep[] {
    const rows = this.db.prepare("SELECT * FROM assistant_plan_steps WHERE plan_id=? ORDER BY seq").all(planId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.assistantPlanStepFromRow(row));
  }

  listAssistantPlanEvents(planId: string): AssistantPlanEvent[] {
    const rows = this.db.prepare("SELECT * FROM assistant_plan_events WHERE plan_id=? ORDER BY seq").all(planId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.assistantPlanEventFromRow(row));
  }

  updateAssistantPlanStep(stepId: string, patch: { status?: AssistantStepStatus; ticketId?: string | null }): AssistantPlanStep {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM assistant_plan_steps WHERE id=?").get(stepId) as unknown as Record<string, unknown> | undefined;
      if (!row) throw new Error(`Assistant plan step not found: ${stepId}`);
      const sets: string[] = [];
      const values: SQLInputValue[] = [];
      if (patch.status !== undefined) {
        if (!ASSISTANT_STEP_STATUSES.includes(patch.status)) throw new Error(`Invalid assistant step status: ${String(patch.status)}`);
        sets.push("status=?"); values.push(patch.status);
      }
      if (patch.ticketId !== undefined) {
        if (patch.ticketId !== null) this.getTask(patch.ticketId);
        sets.push("ticket_id=?"); values.push(patch.ticketId);
      }
      if (sets.length === 0) return this.assistantPlanStepFromRow(row);
      const now = new Date().toISOString();
      values.push(now, stepId);
      this.db.prepare(`UPDATE assistant_plan_steps SET ${sets.join(", ")}, updated_at=? WHERE id=?`).run(...values);
      this.db.prepare("UPDATE assistant_plans SET updated_at=? WHERE id=?").run(now, String(row.plan_id));
      // P0-018: a step status change enters the unified event stream in the same transaction.
      // The source id names the exact transition, so a repeated identical transition is idempotent.
      // A step reaching SUCCEEDED is not overall acceptance; no acceptance is implied here.
      if (patch.status !== undefined && patch.status !== String(row.status)) {
        const revision = this.workItemForPlan(String(row.plan_id));
        if (revision) {
          this.appendWorkItemEvent({
            itemId: revision.itemId, revision: revision.revision, kind: "step_status_changed",
            actor: "system", sourceKind: "plan_step",
            sourceId: `plan:${String(row.plan_id)}:step:${stepId}:${String(row.status)}->${patch.status}`,
            payload: { planId: String(row.plan_id), stepId, stepKey: String(row.step_key), from: String(row.status), to: patch.status, ticketId: patch.ticketId !== undefined ? patch.ticketId : null },
          });
        }
      }
      return this.assistantPlanStepFromRow(this.db.prepare("SELECT * FROM assistant_plan_steps WHERE id=?").get(stepId) as unknown as Record<string, unknown>);
    });
  }

  setAssistantPlanStatus(planId: string, status: AssistantPlanStatus): AssistantPlan {
    return this.transaction(() => {
      const plan = this.getAssistantPlan(planId);
      if (!plan) throw new Error(`Assistant plan not found: ${planId}`);
      const now = new Date().toISOString();
      this.db.prepare("UPDATE assistant_plans SET status=?, updated_at=? WHERE id=?").run(status, now, planId);
      // P0-018: plan completion/failure enters the unified stream as an automatic (system) fact.
      if (plan.status !== status) {
        const revision = this.workItemForPlan(planId);
        if (revision) {
          this.appendWorkItemEvent({
            itemId: revision.itemId, revision: revision.revision, kind: "plan_finished",
            actor: "system", sourceKind: "plan", sourceId: `plan:${planId}:${status}`,
            payload: { planId, from: plan.status, to: status },
          });
        }
      }
      return { ...plan, status, updatedAt: now };
    });
  }

  appendAssistantPlanEvent(input: {
    planId: string; stepId?: string | null; ticketId?: string | null; type: string; actor: string;
    detail: string; data?: Record<string, unknown> | null; createdAt?: string;
  }): AssistantPlanEvent {
    const now = input.createdAt ?? new Date().toISOString();
    const result = this.db.prepare(`INSERT INTO assistant_plan_events(plan_id, step_id, ticket_id, type, actor, detail, data_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.planId, input.stepId ?? null, input.ticketId ?? null, input.type, input.actor, input.detail,
        input.data ? JSON.stringify(input.data) : null, now);
    return {
      seq: Number(result.lastInsertRowid), planId: input.planId, stepId: input.stepId ?? null,
      ticketId: input.ticketId ?? null, type: input.type, actor: input.actor, detail: input.detail,
      data: input.data ?? null, createdAt: now,
    };
  }

  /**
   * Cancels a plan of this actor. Only steps that have no Ticket yet (PENDING/READY) are marked SKIPPED;
   * Tickets already dispatched are left to their normal lifecycle. Terminal plans are refused.
   */
  cancelAssistantPlan(planId: string, actor: string): { plan: AssistantPlan; skippedSteps: number } {
    return this.transaction(() => {
      const plan = this.getAssistantPlan(planId, actor);
      if (!plan) throw new Error(`Assistant plan not found: ${planId}`);
      if (plan.status === "COMPLETED" || plan.status === "FAILED") throw new Error(`Assistant plan is already ${plan.status}.`);
      if (plan.status === "CANCELLED") return { plan, skippedSteps: 0 };
      const now = new Date().toISOString();
      const skipped = this.db.prepare("UPDATE assistant_plan_steps SET status='SKIPPED', updated_at=? WHERE plan_id=? AND status IN ('PENDING','READY')")
        .run(now, planId);
      this.db.prepare("UPDATE assistant_plans SET status='CANCELLED', updated_at=? WHERE id=?").run(now, planId);
      this.appendAssistantPlanEvent({
        planId, type: "plan_cancelled", actor, detail: `Plan cancelled; ${Number(skipped.changes)} undispatched step(s) skipped.`,
        data: { skippedSteps: Number(skipped.changes) },
      });
      // P0-018: cancellation records "stop further dispatch" only; it does not claim in-flight
      // Tickets stopped. The real actor is recorded, not the plan owner.
      const revision = this.workItemForPlan(planId);
      if (revision) {
        this.appendWorkItemEvent({
          itemId: revision.itemId, revision: revision.revision, kind: "plan_cancelled",
          actor, sourceKind: "plan", sourceId: `plan:${planId}:cancelled`,
          payload: { planId, skippedSteps: Number(skipped.changes) },
        });
      }
      return { plan: { ...plan, status: "CANCELLED", updatedAt: now }, skippedSteps: Number(skipped.changes) };
    });
  }

  /**
   * P1-003: a recoverable draft for an ambiguous goal plus one unresolved clarification action.
   * One open draft per actor+project; a repeated ambiguous question reuses the same open draft
   * instead of creating a second pending action. The authoritative revision and progress are untouched.
   */
  createGoalDraft(input: {
    sessionId: string; projectId: string | null; actor: string; originalRequest: string; question: string;
  }): GoalDraftRecord {
    return this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT * FROM goal_drafts WHERE actor=? AND project_id IS ? AND status='OPEN' ORDER BY created_at DESC LIMIT 1",
      ).get(input.actor, input.projectId) as unknown as GoalDraftRow | undefined;
      if (existing) return rowToGoalDraft(existing);
      const now = new Date().toISOString();
      const id = `AGD-${randomUUID().slice(0, 12).toUpperCase()}`;
      this.db.prepare(
        `INSERT INTO goal_drafts(id, session_id, project_id, actor, original_request, question, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      ).run(id, input.sessionId, input.projectId, input.actor, input.originalRequest, input.question, now, now);
      return rowToGoalDraft(this.db.prepare("SELECT * FROM goal_drafts WHERE id=?").get(id) as unknown as GoalDraftRow);
    });
  }

  getOpenGoalDraft(actor: string, projectId: string | null): GoalDraftRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM goal_drafts WHERE actor=? AND project_id IS ? AND status='OPEN' ORDER BY created_at DESC LIMIT 1",
    ).get(actor, projectId) as unknown as GoalDraftRow | undefined;
    return row ? rowToGoalDraft(row) : null;
  }

  /** P1-004: the open draft bound to a specific session, so only that session's answers apply. */
  getOpenGoalDraftForSession(sessionId: string, actor: string): GoalDraftRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM goal_drafts WHERE session_id=? AND actor=? AND status='OPEN' ORDER BY created_at DESC LIMIT 1",
    ).get(sessionId, actor) as unknown as GoalDraftRow | undefined;
    return row ? rowToGoalDraft(row) : null;
  }

  /**
   * P1-007: persist the server-confirmed stop binding (revision, mode, ticket ID set, token).
   * The client never self-reports the current set; a changed set produces a new confirmation and
   * the old one becomes stale. Returns the stored confirmation.
   */
  confirmStop(input: {
    itemId: string; revision: number; mode: "stopFurtherDispatch" | "stopIncludingInFlight";
    ticketIds: string[]; confirmToken: string; actor: string;
  }): StopConfirmationRecord {
    return this.transaction(() => {
      if (!this.getWorkItem(input.itemId)) throw new Error(`Work item not found: ${input.itemId}`);
      if (!Number.isInteger(input.revision) || input.revision < 1) throw new Error("Stop confirmation revision must be a positive integer.");
      if (!input.confirmToken) throw new Error("Stop confirmation requires a server preview token.");
      if (!input.actor.trim()) throw new Error("Stop confirmation requires an authenticated actor.");
      const ticketIdsJson = JSON.stringify([...new Set(input.ticketIds)].sort());
      const existing = this.findStopConfirmation(input);
      if (existing) return existing;
      const id = `SCP-${randomUUID().slice(0, 12).toUpperCase()}`;
      const now = new Date().toISOString();
      this.db.prepare(
        `INSERT INTO stop_confirmations(id, item_id, revision, mode, ticket_ids_json, confirm_token, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, input.itemId, input.revision, input.mode, ticketIdsJson, input.confirmToken, input.actor, now);
      return this.getStopConfirmation(id)!;
    });
  }

  /**
   * Find an immutable stop confirmation bound to the exact server preview and actor. The route
   * uses this before freshness checks so a lost response can replay the original result after
   * the Ticket set has legitimately changed.
   */
  findStopConfirmation(input: {
    itemId: string; revision: number; mode: "stopFurtherDispatch" | "stopIncludingInFlight";
    ticketIds: string[]; confirmToken: string; actor: string;
  }): StopConfirmationRecord | null {
    const ticketIdsJson = JSON.stringify([...new Set(input.ticketIds)].sort());
    const row = this.db.prepare(
      `SELECT * FROM stop_confirmations
       WHERE item_id=? AND revision=? AND mode=? AND ticket_ids_json=? AND confirm_token=? AND actor=?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).get(
      input.itemId, input.revision, input.mode, ticketIdsJson, input.confirmToken, input.actor,
    ) as unknown as StopConfirmationRow | undefined;
    return row ? rowToStopConfirmation(row) : null;
  }

  getStopConfirmation(id: string): StopConfirmationRecord | null {
    const row = this.db.prepare("SELECT * FROM stop_confirmations WHERE id=?").get(id) as unknown as StopConfirmationRow | undefined;
    return row ? rowToStopConfirmation(row) : null;
  }

  /** The latest confirmation for an item+revision, or null. */
  latestStopConfirmation(itemId: string, revision: number): StopConfirmationRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM stop_confirmations WHERE item_id=? AND revision=? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(itemId, revision) as unknown as StopConfirmationRow | undefined;
    return row ? rowToStopConfirmation(row) : null;
  }

  /**
   * P1-010: append a per-ticket stop receipt. Append-only: a later state never overwrites history.
   * The latest receipt per ticket is derived by ordering, not by mutation.
   */
  recordStopReceipt(input: {
    ticketId: string; itemId: string; revision: number; confirmationId: string;
    result: "stopped" | "processing" | "failed" | "unknown"; note?: string | null;
  }): number {
    const result = this.db.prepare(
      `INSERT INTO ticket_stop_receipts(ticket_id, item_id, revision, confirmation_id, result, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(input.ticketId, input.itemId, input.revision, input.confirmationId, input.result, input.note ?? null, new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  /** All receipts for a confirmation, in order. */
  listStopReceipts(confirmationId: string): Array<{ ticketId: string; result: string; note: string | null; createdAt: string; seq: number }> {
    const rows = this.db.prepare(
      "SELECT ticket_id, result, note, created_at, seq FROM ticket_stop_receipts WHERE confirmation_id=? ORDER BY seq",
    ).all(confirmationId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ticketId: String(r.ticket_id), result: String(r.result), note: r.note ? String(r.note) : null, createdAt: String(r.created_at), seq: Number(r.seq) }));
  }

  /** The latest receipt for one Ticket, or null. */
  latestStopReceipt(ticketId: string): { result: string; note: string | null; createdAt: string } | null {
    const row = this.db.prepare(
      "SELECT result, note, created_at FROM ticket_stop_receipts WHERE ticket_id=? ORDER BY seq DESC LIMIT 1",
    ).get(ticketId) as unknown as Record<string, unknown> | undefined;
    return row ? { result: String(row.result), note: row.note ? String(row.note) : null, createdAt: String(row.created_at) } : null;
  }

  /** The latest receipt for one Ticket within one confirmed command. */
  latestStopReceiptForConfirmation(
    confirmationId: string,
    ticketId: string,
  ): { result: "stopped" | "processing" | "failed" | "unknown"; note: string | null; createdAt: string; seq: number } | null {
    const row = this.db.prepare(
      `SELECT result, note, created_at, seq FROM ticket_stop_receipts
       WHERE confirmation_id=? AND ticket_id=? ORDER BY seq DESC LIMIT 1`,
    ).get(confirmationId, ticketId) as unknown as Record<string, unknown> | undefined;
    return row ? {
      result: String(row.result) as "stopped" | "processing" | "failed" | "unknown",
      note: row.note ? String(row.note) : null,
      createdAt: String(row.created_at),
      seq: Number(row.seq),
    } : null;
  }

  /**
   * P1-010: the confirmed Tickets that are safe to retry — their latest receipt is unknown/failed
   * and the Ticket is still in flight. A stopped or terminal Ticket is never retried.
   */
  retryableStopTickets(confirmationId: string): string[] {
    const confirmation = this.db.prepare("SELECT * FROM stop_confirmations WHERE id=?").get(confirmationId) as unknown as StopConfirmationRow | undefined;
    if (!confirmation) return [];
    const ticketIds = JSON.parse(String(confirmation.ticket_ids_json)) as string[];
    const retryable: string[] = [];
    for (const ticketId of ticketIds) {
      // Retry decisions belong to this immutable command. A receipt from an older confirmation
      // must not suppress or authorize a retry here.
      const latest = this.latestStopReceiptForConfirmation(confirmationId, ticketId);
      if (!latest || latest.result === "failed" || latest.result === "unknown") {
        let task; try { task = this.getTask(ticketId); } catch { task = null; }
        if (task && !(TERMINAL_TICKET_STATES as readonly string[]).includes(task.state)) retryable.push(ticketId);
      }
    }
    return retryable;
  }

  /**
   * P1-013: freeze the candidate set at the start of an overall acceptance. The frozen version is
   * never mutated afterwards; re-verification reads the same frozen version.
   */
  freezeOverallAcceptance(input: { itemId: string; revision: number; candidateJson: string }): OverallAcceptanceFreezeRecord {
    return this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT * FROM overall_acceptance_freezes WHERE item_id=? AND revision=? ORDER BY frozen_at DESC, rowid DESC LIMIT 1",
      ).get(input.itemId, input.revision) as unknown as OverallAcceptanceFreezeRow | undefined;
      // The same candidate set is immutable and replayed. A new ticket/attempt or composition
      // produces a new immutable snapshot; earlier snapshots stay available as history.
      if (existing && existing.candidate_json === input.candidateJson) return rowToFreeze(existing);
      const id = `OAF-${randomUUID().slice(0, 12).toUpperCase()}`;
      this.db.prepare(
        "INSERT INTO overall_acceptance_freezes(id, item_id, revision, candidate_json, frozen_at) VALUES (?, ?, ?, ?, ?)",
      ).run(id, input.itemId, input.revision, input.candidateJson, new Date().toISOString());
      return rowToFreeze(this.db.prepare("SELECT * FROM overall_acceptance_freezes WHERE id=?").get(id) as unknown as OverallAcceptanceFreezeRow);
    });
  }

  /** The frozen candidate set for an item+revision, or null. */
  getOverallAcceptanceFreeze(itemId: string, revision: number): OverallAcceptanceFreezeRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM overall_acceptance_freezes WHERE item_id=? AND revision=? ORDER BY frozen_at DESC, rowid DESC LIMIT 1",
    ).get(itemId, revision) as unknown as OverallAcceptanceFreezeRow | undefined;
    return row ? rowToFreeze(row) : null;
  }

  /**
   * P1-018: enqueue a notification message in the caller's transaction. The unique dedup key makes
   * a repeated fact produce one message; a transaction rollback removes it with the fact. Nothing
   * is sent here and no secret enters the message body.
   */
  enqueueNotification(input: {
    dedupKey: string; recipient: string; channel: "panel" | "email" | "webhook";
    targetItemId?: string | null; targetTicketId?: string | null; factId: string; kind: string;
  }): { id: string; duplicate: boolean } {
    const existing = this.db.prepare("SELECT id FROM notification_outbox WHERE dedup_key=?").get(input.dedupKey) as { id: string } | undefined;
    if (existing) return { id: existing.id, duplicate: true };
    const id = `NOUT-${randomUUID().slice(0, 12).toUpperCase()}`;
    this.db.prepare(
      `INSERT INTO notification_outbox(id, dedup_key, recipient, channel, target_item_id, target_ticket_id, fact_id, kind, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?)`,
    ).run(id, input.dedupKey, input.recipient, input.channel, input.targetItemId ?? null, input.targetTicketId ?? null, input.factId, input.kind, new Date().toISOString());
    return { id, duplicate: false };
  }

  /** Queued notification messages, oldest first. */
  listNotificationOutbox(state?: "QUEUED" | "SENT" | "FAILED" | "UNKNOWN"): Array<{ id: string; dedupKey: string; recipient: string; channel: string; factId: string; kind: string; state: string }> {
    const rows = (state
      ? this.db.prepare("SELECT * FROM notification_outbox WHERE state=? ORDER BY created_at, id").all(state)
      : this.db.prepare("SELECT * FROM notification_outbox ORDER BY created_at, id").all()) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ id: String(r.id), dedupKey: String(r.dedup_key), recipient: String(r.recipient), channel: String(r.channel), factId: String(r.fact_id), kind: String(r.kind), state: String(r.state) }));
  }

  /** Mark a queued message SENT or FAILED; a receipt never creates a second intent. */
  markNotificationOutboxState(id: string, state: "SENT" | "FAILED" | "UNKNOWN"): boolean {
    const result = this.db.prepare("UPDATE notification_outbox SET state=? WHERE id=? AND state='QUEUED'").run(state, id);
    return Number(result.changes) > 0;
  }

  /**
   * P1-019: durably claim a fresh queued batch. Claims are atomic and leased; an expired lease is
   * converted to UNKNOWN, never to QUEUED, because the adapter may already have delivered it.
   */
  claimNotificationOutbox(input: { owner: string; now?: Date; leaseMs?: number; limit?: number }): Array<{
    id: string; dedupKey: string; recipient: string; channel: string; factId: string; kind: string; state: string;
  }> {
    if (!input.owner.trim()) throw new Error("Notification dispatch claim requires an owner.");
    const now = input.now ?? new Date();
    const leaseMs = input.leaseMs ?? 30_000;
    if (!Number.isInteger(leaseMs) || leaseMs < 100 || leaseMs > 10 * 60 * 1000) {
      throw new Error("Notification dispatch lease must be between 100ms and 10 minutes.");
    }
    return this.transaction(() => {
      const nowIso = now.toISOString();
      // A crashed dispatcher after an external side effect is ambiguous. Preserve it as UNKNOWN
      // for explicit reconciliation instead of risking a duplicate external delivery.
      this.db.prepare(
        `UPDATE notification_outbox
         SET state='UNKNOWN', lease_owner=NULL, lease_expires_at=NULL
         WHERE state='QUEUED' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`,
      ).run(nowIso);
      const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), 500);
      const rows = this.db.prepare(
        `SELECT * FROM notification_outbox
         WHERE state='QUEUED' AND lease_owner IS NULL
         ORDER BY created_at, id LIMIT ${limit}`,
      ).all() as unknown as Array<Record<string, unknown>>;
      const expires = new Date(now.getTime() + leaseMs).toISOString();
      const claimed: Array<{
        id: string; dedupKey: string; recipient: string; channel: string; factId: string; kind: string; state: string;
      }> = [];
      for (const row of rows) {
        const updated = this.db.prepare(
          `UPDATE notification_outbox
           SET lease_owner=?, lease_expires_at=?, attempts=attempts+1
           WHERE id=? AND state='QUEUED' AND lease_owner IS NULL`,
        ).run(input.owner, expires, String(row.id));
        if (Number(updated.changes) !== 1) continue;
        claimed.push({
          id: String(row.id), dedupKey: String(row.dedup_key), recipient: String(row.recipient),
          channel: String(row.channel), factId: String(row.fact_id), kind: String(row.kind), state: "QUEUED",
        });
      }
      return claimed;
    });
  }

  /** Finish a claimed message only while this owner still holds the lease. */
  completeNotificationOutbox(id: string, owner: string, state: "SENT" | "FAILED" | "UNKNOWN"): boolean {
    const result = this.db.prepare(
      `UPDATE notification_outbox
       SET state=?, lease_owner=NULL, lease_expires_at=NULL
       WHERE id=? AND state='QUEUED' AND lease_owner=?`,
    ).run(state, id, owner);
    return Number(result.changes) === 1;
  }

  /** Release an unclaimed message back to QUEUED without pretending an external attempt occurred. */
  releaseNotificationOutbox(id: string, owner: string): boolean {
    const result = this.db.prepare(
      `UPDATE notification_outbox
       SET lease_owner=NULL, lease_expires_at=NULL
       WHERE id=? AND state='QUEUED' AND lease_owner=?`,
    ).run(id, owner);
    return Number(result.changes) === 1;
  }

  /** Explicitly re-queue FAILED messages; SENT and ambiguous UNKNOWN messages are never retried here. */
  requeueFailedNotifications(): number {
    const result = this.db.prepare(
      `UPDATE notification_outbox
       SET state='QUEUED', lease_owner=NULL, lease_expires_at=NULL
       WHERE state='FAILED'`,
    ).run();
    return Number(result.changes);
  }

  /**
   * Map only real actionable work-item facts into the panel outbox. No model call, no external
   * channel and no guessed recipient: an item without an owner produces no notification.
   */
  private enqueueNotificationForWorkItemFact(
    item: WorkItemRecord,
    input: {
      kind: string; sourceKind: string; sourceId: string;
      payload?: Record<string, unknown> | null;
    },
    seq: number,
  ): void {
    const recipient = item.ownerActor?.trim();
    if (!recipient) return;
    let notificationKind: string | null = null;
    if (input.kind === "overall_acceptance_passed") notificationKind = "accepted";
    else if (input.kind === "overall_acceptance_failed") notificationKind = "acceptance_failed";
    else if (input.kind === "delivery_invalidated") notificationKind = "evidence_invalidated";
    else if (input.kind === "plan_cancelled") notificationKind = "stop_requested";
    else if (input.kind === "ticket_stop_receipt") notificationKind = "stop_receipt";
    else if (input.kind === "ticket_state_changed") {
      const to = typeof input.payload?.to === "string" ? input.payload.to : "";
      if (to === "NEEDS_CLARIFICATION") notificationKind = "clarification_needed";
      else if (to === "AWAITING_CONFIRMATION" || to === "WAITING_USER") notificationKind = "decision_needed";
      else if (to === "FAILED" || to === "BUDGET_EXHAUSTED" || to === "PARTIAL") notificationKind = "blocked";
    }
    if (!notificationKind) return;
    const targetTicketId = typeof input.payload?.ticketId === "string" ? input.payload.ticketId : null;
    const factId = `${input.sourceKind}:${input.sourceId}:${input.kind}:${seq}`;
    const dedupKey = createHash("sha256")
      .update([recipient, "panel", item.id, targetTicketId ?? "", factId, notificationKind].join("\u0000"))
      .digest("hex");
    this.enqueueNotification({
      dedupKey, recipient, channel: "panel", targetItemId: item.id,
      ...(targetTicketId ? { targetTicketId } : {}), factId, kind: notificationKind,
    });
  }

  /**
   * P2-003: register one review session per ticket candidate commit. Replaying the same candidate
   * returns the same session; a new candidate for the same ticket creates a new version and marks
   * the previous one stale. Committed candidates are keyed by finalHead; uncommitted candidates
   * are keyed by the persisted workspace fingerprint and retain their current HEAD for display.
   * No admin cookie or host path is stored.
   */
  registerReviewSession(input: {
    itemId: string; ticketId: string; projectId: string; actor: string;
    hostId: string; workspaceId: string; baseCommit: string; finalHead: string;
    finalTree: string | null; candidateKind: "committed" | "uncommitted";
    baseTree?: string | null; workspaceFingerprint?: string | null; files?: string[];
  }): { session: ReviewSessionRecord; duplicate: boolean } {
    return this.transaction(() => {
      const hexCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
      const baseTree = input.baseTree ?? null;
      const workspaceFingerprint = input.workspaceFingerprint ?? null;
      const files = [...new Set(input.files ?? [])].sort();
      if (files.some((file) => !isSafeReviewFile(file))) {
        throw new Error("Review session file list is invalid.");
      }
      if (!hexCommit.test(input.finalHead) || !hexCommit.test(input.baseCommit)) {
        throw new Error("Review session requires exact commit hashes.");
      }
      if (input.candidateKind === "uncommitted") {
        if (!baseTree || !hexCommit.test(baseTree)) {
          throw new Error("An uncommitted review session requires its exact base tree.");
        }
        if (!workspaceFingerprint || !/^[a-f0-9]{64}$/.test(workspaceFingerprint)) {
          throw new Error("An uncommitted review session requires its workspace fingerprint.");
        }
        if (input.finalTree !== null) {
          throw new Error("An uncommitted review session cannot bind an immutable final tree.");
        }
      } else {
        if (!input.finalTree || !hexCommit.test(input.finalTree)) {
          throw new Error("A committed review session requires its exact final tree.");
        }
        if (baseTree !== null || workspaceFingerprint !== null) {
          throw new Error("A committed review session cannot bind uncommitted-only identity.");
        }
      }
      const candidateKey = input.candidateKind === "uncommitted" ? workspaceFingerprint! : input.finalHead;
      const existing = this.db.prepare(
        "SELECT * FROM review_sessions WHERE ticket_id=? AND final_head=?",
      ).get(input.ticketId, candidateKey) as unknown as ReviewSessionRow | undefined;
      if (existing) {
        const session = rowToReviewSession(existing);
        // v37 rows predate the persisted file list. They remain valid and are backfilled on the
        // first authoritative replay; a row written by v38+ must match its complete file list.
        const filesAreBound = existing.files_json !== null;
        if (session.itemId !== input.itemId || session.projectId !== input.projectId
          || session.actor !== input.actor || session.hostId !== input.hostId
          || session.workspaceId !== input.workspaceId || session.baseCommit !== input.baseCommit
          || session.finalHead !== input.finalHead || session.finalTree !== input.finalTree
          || session.candidateKind !== input.candidateKind || session.baseTree !== baseTree
          || session.workspaceFingerprint !== workspaceFingerprint
          || (filesAreBound && JSON.stringify(session.files) !== JSON.stringify(files))) {
          throw new Error("Review session candidate is already bound to another scope or review identity.");
        }
        if (!filesAreBound) {
          this.db.prepare(
            "UPDATE review_sessions SET files_json=?, head_commit=COALESCE(head_commit, final_head) WHERE id=?",
          ).run(JSON.stringify(files), existing.id);
        }
        // Content identity is stable: returning to an earlier uncommitted fingerprint reuses that
        // review object. It becomes current again and supersedes whichever candidate followed it.
        if (existing.status === "stale") {
          this.db.prepare(
            "UPDATE review_sessions SET status='stale' WHERE ticket_id=? AND status='current' AND id<>?",
          ).run(input.ticketId, existing.id);
          this.db.prepare("UPDATE review_sessions SET status='current' WHERE id=?").run(existing.id);
        }
        return {
          session: rowToReviewSession(
            this.db.prepare("SELECT * FROM review_sessions WHERE id=?").get(existing.id) as unknown as ReviewSessionRow,
          ),
          duplicate: true,
        };
      }
      // A new candidate for the same ticket marks the previous current session stale.
      this.db.prepare(
        "UPDATE review_sessions SET status='stale' WHERE ticket_id=? AND status='current'",
      ).run(input.ticketId);
      const versionRow = this.db.prepare(
        "SELECT COUNT(*) AS c FROM review_sessions WHERE ticket_id=?",
      ).get(input.ticketId) as { c: number };
      const id = `RVS-${randomUUID().slice(0, 12).toUpperCase()}`;
      this.db.prepare(
        `INSERT INTO review_sessions(id, item_id, ticket_id, project_id, actor, host_id, workspace_id,
          base_commit, final_head, head_commit, final_tree, candidate_kind, base_tree,
          workspace_fingerprint, files_json, description_version, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?)`,
      ).run(id, input.itemId, input.ticketId, input.projectId, input.actor, input.hostId, input.workspaceId,
        input.baseCommit, candidateKey, input.finalHead, input.finalTree, input.candidateKind, baseTree,
        workspaceFingerprint, JSON.stringify(files), Number(versionRow.c) + 1, new Date().toISOString());
      return { session: rowToReviewSession(this.db.prepare("SELECT * FROM review_sessions WHERE id=?").get(id) as unknown as ReviewSessionRow), duplicate: false };
    });
  }

  getReviewSession(id: string): ReviewSessionRecord | null {
    const row = this.db.prepare("SELECT * FROM review_sessions WHERE id=?").get(id) as unknown as ReviewSessionRow | undefined;
    return row ? rowToReviewSession(row) : null;
  }

  /** Review sessions of an item, newest first; optionally restricted to an actor or project. */
  listReviewSessions(itemId: string, actor?: string, projectId?: string): ReviewSessionRecord[] {
    const clauses = ["item_id=?"];
    const args: SQLInputValue[] = [itemId];
    if (actor !== undefined) { clauses.push("actor=?"); args.push(actor); }
    if (projectId !== undefined) { clauses.push("project_id=?"); args.push(projectId); }
    const rows = this.db.prepare(`SELECT * FROM review_sessions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id`).all(...args) as unknown as ReviewSessionRow[];
    return rows.map(rowToReviewSession);
  }

  /**
   * P2-008: import one annotation draft idempotently. The unique dedup key makes a replayed note
   * add no row; an edited body under the same note id is a new version and never overwrites a
   * confirmed one. The server re-validates, so a client-self-reported actor/candidate/path is never
   * trusted blindly.
   */
  importAnnotationDraft(input: {
    noteId: string; version: number; ticketId: string; itemId: string; projectId: string; actor: string;
    reviewSessionId: string;
    candidate: string; file: string; lineStart: number; lineEnd: number; body: string; source: string; dedupKey: string;
  }): { id: string; duplicate: boolean } {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT id FROM annotation_imports WHERE dedup_key=?").get(input.dedupKey) as { id: string } | undefined;
      if (existing) return { id: existing.id, duplicate: true };
      const id = `ANN-${randomUUID().slice(0, 12).toUpperCase()}`;
      this.db.prepare(
        `INSERT INTO annotation_imports(id, note_id, version, ticket_id, item_id, project_id, actor,
          review_session_id, candidate, file, line_start, line_end, body, source, dedup_key, confirmed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      ).run(id, input.noteId, input.version, input.ticketId, input.itemId, input.projectId, input.actor,
        input.reviewSessionId,
        input.candidate, input.file, input.lineStart, input.lineEnd, input.body, input.source, input.dedupKey, new Date().toISOString());
      return { id, duplicate: false };
    });
  }

  /** Import rows for a note+candidate, oldest first. */
  listAnnotationImports(noteId: string, candidate: string): Array<{ id: string; version: number; body: string; source: string; confirmed: number }> {
    const rows = this.db.prepare(
      "SELECT id, version, body, source, confirmed FROM annotation_imports WHERE note_id=? AND candidate=? ORDER BY created_at, id",
    ).all(noteId, candidate) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ id: String(r.id), version: Number(r.version), body: String(r.body), source: String(r.source), confirmed: Number(r.confirmed) }));
  }

  /** Mark an imported annotation confirmed; a confirmed row is never overwritten. */
  confirmAnnotationImport(id: string): boolean {
    const result = this.db.prepare("UPDATE annotation_imports SET confirmed=1 WHERE id=? AND confirmed=0").run(id);
    return Number(result.changes) > 0;
  }

  /**
   * P2-010: save a feedback draft for the user's confirmation. The system stores it but never
   * auto-sends it to a Worker; edits preserve the annotation source and version. One draft per
   * item+actor+candidate; saving again updates it in place.
   */
  saveFeedbackDraft(input: {
    itemId: string; projectId: string; actor: string; candidate: string;
    entries: Array<{ noteId: string; version: number; body: string; source: string; included: boolean; staleReason: string | null }>;
  }): FeedbackDraftRecord {
    return this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT id FROM feedback_drafts WHERE item_id=? AND actor=? AND candidate=?",
      ).get(input.itemId, input.actor, input.candidate) as { id: string } | undefined;
      const now = new Date().toISOString();
      const entriesJson = JSON.stringify(input.entries);
      if (existing) {
        this.db.prepare("UPDATE feedback_drafts SET entries_json=?, updated_at=? WHERE id=?").run(entriesJson, now, existing.id);
        return this.getFeedbackDraft(existing.id)!;
      }
      const id = `FBD-${randomUUID().slice(0, 12).toUpperCase()}`;
      this.db.prepare(
        "INSERT INTO feedback_drafts(id, item_id, project_id, actor, candidate, entries_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, input.itemId, input.projectId, input.actor, input.candidate, entriesJson, now, now);
      return this.getFeedbackDraft(id)!;
    });
  }

  getFeedbackDraft(id: string): FeedbackDraftRecord | null {
    const row = this.db.prepare("SELECT * FROM feedback_drafts WHERE id=?").get(id) as unknown as FeedbackDraftRow | undefined;
    return row ? rowToFeedbackDraft(row) : null;
  }

  listFeedbackDrafts(itemId: string, actor: string): FeedbackDraftRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM feedback_drafts WHERE item_id=? AND actor=? ORDER BY updated_at DESC, id",
    ).all(itemId, actor) as unknown as FeedbackDraftRow[];
    return rows.map(rowToFeedbackDraft);
  }

  resolveGoalDraft(id: string, status: "ANSWERED" | "CANCELLED", actor: string): GoalDraftRecord | null {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM goal_drafts WHERE id=? AND actor=?").get(id, actor) as unknown as GoalDraftRow | undefined;
      if (!row || row.status !== "OPEN") return row ? rowToGoalDraft(row) : null;
      const now = new Date().toISOString();
      this.db.prepare("UPDATE goal_drafts SET status=?, updated_at=? WHERE id=?").run(status, now, id);
      return rowToGoalDraft(this.db.prepare("SELECT * FROM goal_drafts WHERE id=?").get(id) as unknown as GoalDraftRow);
    });
  }

  listGoalDrafts(actor: string, projectId?: string | null): GoalDraftRecord[] {
    const rows = (projectId
      ? this.db.prepare("SELECT * FROM goal_drafts WHERE actor=? AND project_id=? ORDER BY created_at DESC, id").all(actor, projectId)
      : this.db.prepare("SELECT * FROM goal_drafts WHERE actor=? ORDER BY created_at DESC, id").all(actor)) as unknown as GoalDraftRow[];
    return rows.map(rowToGoalDraft);
  }

  /**
   * Read-only aggregation for the assistant's task statistics. Assistant Tickets are those linked from an
   * assistant message of this actor or from a plan step of this actor; the assistant's own spend is the
   * `assistant` system-budget category, which is shared with the rest of the system.
   */
  getAssistantTaskStats(actor: string, projectId?: string | null, now = new Date()): AssistantTaskStats {
    const scopedProject = projectId && projectId.trim() ? projectId.trim() : null;
    const ticketArgs: SQLInputValue[] = scopedProject ? [actor, actor, scopedProject] : [actor, actor];
    const ticketRows = this.db.prepare(`
      SELECT t.id, t.project_id, t.state, t.created_at, t.updated_at FROM tasks t
      WHERE (
        t.id IN (SELECT m.ticket_id FROM assistant_messages m JOIN assistant_sessions s ON s.id=m.session_id
                 WHERE s.actor=? AND m.ticket_id IS NOT NULL)
        OR t.id IN (SELECT st.ticket_id FROM assistant_plan_steps st JOIN assistant_plans p ON p.id=st.plan_id
                    WHERE p.actor=? AND st.ticket_id IS NOT NULL)
      )${scopedProject ? " AND t.project_id=?" : ""}
    `).all(...ticketArgs) as unknown as Array<{ id: string; project_id: string; state: TicketState; created_at: string; updated_at: string }>;
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const byState: Record<string, number> = {};
    let active = 0; let delivered = 0; let failed = 0; let createdLast7Days = 0; let deliveredLast7Days = 0;
    const byProjectMap = new Map<string, AssistantTaskStats["byProject"][number]>();
    const projectEntry = (id: string): AssistantTaskStats["byProject"][number] => {
      let entry = byProjectMap.get(id);
      if (!entry) { entry = { projectId: id, tickets: 0, active: 0, delivered: 0, failed: 0, plans: 0 }; byProjectMap.set(id, entry); }
      return entry;
    };
    for (const row of ticketRows) {
      byState[row.state] = (byState[row.state] ?? 0) + 1;
      if (row.state === "DELIVERED") delivered += 1;
      if (row.state === "FAILED") failed += 1;
      const isTerminal = (TERMINAL_TICKET_STATES as readonly string[]).includes(row.state) || row.state === "PARTIAL";
      if (!isTerminal) active += 1;
      if (row.created_at >= sevenDaysAgo) createdLast7Days += 1;
      if (row.state === "DELIVERED" && row.updated_at >= sevenDaysAgo) deliveredLast7Days += 1;
      const entry = projectEntry(row.project_id);
      entry.tickets += 1;
      if (row.state === "DELIVERED") entry.delivered += 1;
      if (row.state === "FAILED") entry.failed += 1;
      if (!isTerminal) entry.active += 1;
    }
    const planArgs: SQLInputValue[] = scopedProject ? [actor, scopedProject] : [actor];
    const planRows = this.db.prepare(`SELECT p.id, p.project_id, p.status FROM assistant_plans p
      WHERE p.actor=?${scopedProject ? " AND p.project_id=?" : ""}`).all(...planArgs) as unknown as Array<{ id: string; project_id: string; status: AssistantPlanStatus }>;
    let planActive = 0; let planCompleted = 0; let planFailed = 0; let planCancelled = 0;
    for (const plan of planRows) {
      if (plan.status === "ACTIVE") planActive += 1;
      else if (plan.status === "COMPLETED") planCompleted += 1;
      else if (plan.status === "FAILED") planFailed += 1;
      else planCancelled += 1;
      projectEntry(plan.project_id).plans += 1;
    }
    const stepRows = this.db.prepare(`SELECT st.status AS status, COUNT(*) AS count FROM assistant_plan_steps st
      JOIN assistant_plans p ON p.id=st.plan_id WHERE p.actor=?${scopedProject ? " AND p.project_id=?" : ""} GROUP BY st.status`)
      .all(...planArgs) as unknown as Array<{ status: string; count: number }>;
    const stepsByStatus: Record<string, number> = {};
    for (const row of stepRows) stepsByStatus[row.status] = Number(row.count);
    const sessionRow = this.db.prepare(`SELECT COUNT(*) AS count FROM assistant_sessions WHERE actor=?${scopedProject ? " AND project_id=?" : ""}`)
      .get(...planArgs) as { count: number };
    const messageRow = this.db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN m.role='user' THEN 1 ELSE 0 END), 0) AS user_count
      FROM assistant_messages m JOIN assistant_sessions s ON s.id=m.session_id
      WHERE s.actor=?${scopedProject ? " AND s.project_id=?" : ""}`).get(...planArgs) as { total: number; user_count: number };
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const usageSince = (since: string): { calls: number; tokens: number } => this.db.prepare(
      "SELECT COUNT(*) AS calls, COALESCE(SUM(total),0) AS tokens FROM system_usage_records WHERE category=? AND created_at>=?",
    ).get(ASSISTANT_BUDGET_CATEGORY, since) as { calls: number; tokens: number };
    const todayUsage = usageSince(dayStart);
    const weekUsage = usageSince(sevenDaysAgo);
    return {
      generatedAt: now.toISOString(),
      projectId: scopedProject,
      tickets: { total: ticketRows.length, byState, active, delivered, failed, createdLast7Days, deliveredLast7Days },
      plans: { total: planRows.length, active: planActive, completed: planCompleted, failed: planFailed, cancelled: planCancelled, stepsByStatus },
      assistant: {
        sessions: Number(sessionRow.count), messages: Number(messageRow.total), userMessages: Number(messageRow.user_count),
        callsToday: Number(todayUsage.calls), callsLast7Days: Number(weekUsage.calls),
        tokensToday: Number(todayUsage.tokens), tokensLast7Days: Number(weekUsage.tokens),
      },
      byProject: [...byProjectMap.values()].sort((a, b) => a.projectId.localeCompare(b.projectId)),
    };
  }

  /**
   * P0-013: idempotent work-item registration. One transaction creates or retrieves the unique
   * WorkItem for (project_id, origin_kind, origin_key) together with its first confirmed revision.
   * The same key with different content (title or owner) is refused, never merged. No Ticket
   * mapping, no progress, no model content: titles and times are never dedup keys.
   */
  registerWorkItem(input: {
    projectId: string;
    originKind: (typeof WORK_ITEM_ORIGIN_KINDS)[number];
    originKey: string;
    title: string;
    originalRequest?: string | null;
    ownerActor?: string | null;
    sourceMessageId?: string | null;
    goal: string;
    acceptance: ReadonlyArray<string>;
    planId?: string | null;
  }): { item: WorkItemRecord; revision: WorkItemRevisionRecord; created: boolean } {
    return this.transaction(() => {
      const projectId = input.projectId.trim();
      if (!projectId) throw new Error("Work item requires a project.");
      if (!WORK_ITEM_ORIGIN_KINDS.includes(input.originKind)) throw new Error(`Unknown work-item origin kind: ${input.originKind}`);
      const originKey = input.originKey.trim();
      if (!originKey) throw new Error("Work item requires an origin key.");
      const title = input.title.trim();
      if (!title || title.length > 200) throw new Error("Work item title must be 1-200 characters.");
      const goal = input.goal.trim();
      if (!goal || goal.length > 2000) throw new Error("Work item goal must be 1-2000 characters.");
      const ownerActor = input.ownerActor === undefined ? null : input.ownerActor;
      const originalRequest = input.originalRequest ?? null;
      const sourceMessageId = input.sourceMessageId ?? null;
      const now = new Date().toISOString();

      const existing = this.db.prepare(
        "SELECT * FROM work_items WHERE project_id=? AND origin_kind=? AND origin_key=?",
      ).get(projectId, input.originKind, originKey) as unknown as Record<string, unknown> | undefined;
      if (existing) {
        if (String(existing.title) !== title) {
          throw new Error(`Work item origin ${input.originKind}:${originKey} already exists with a different title.`);
        }
        if ((existing.owner_actor as string | null) !== ownerActor) {
          throw new Error(`Work item origin ${input.originKind}:${originKey} already exists with a different owner.`);
        }
        const item = this.workItemFromRow(existing);
        const revision = this.latestWorkItemRevision(item.id)!;
        return { item, revision, created: false };
      }

      const id = `W-${randomUUID()}`;
      this.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, original_request, source_message_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, projectId, ownerActor, input.originKind, originKey, title, originalRequest, sourceMessageId, now);
      const revision = this.insertWorkItemRevision({ itemId: id, revision: 1, planId: input.planId ?? null, goal, acceptance: [...input.acceptance], changeReason: null, createdAt: now });
      return { item: this.workItemFromRow(this.db.prepare("SELECT * FROM work_items WHERE id=?").get(id) as unknown as Record<string, unknown>), revision, created: true };
    });
  }

  /** One work item by ID, or null. */
  getWorkItem(id: string): WorkItemRecord | null {
    const row = this.db.prepare("SELECT * FROM work_items WHERE id=?").get(id) as unknown as Record<string, unknown> | undefined;
    return row ? this.workItemFromRow(row) : null;
  }

  /** All work items of one project, newest first. */
  listWorkItemsByProject(projectId: string): WorkItemRecord[] {
    const rows = this.db.prepare("SELECT * FROM work_items WHERE project_id=? ORDER BY created_at DESC, id").all(projectId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.workItemFromRow(row));
  }

  /** The current (highest) confirmed revision of a work item, or null. */
  latestWorkItemRevision(itemId: string): WorkItemRevisionRecord | null {
    const row = this.db.prepare("SELECT * FROM work_item_revisions WHERE item_id=? ORDER BY revision DESC LIMIT 1").get(itemId) as unknown as Record<string, unknown> | undefined;
    return row ? this.workItemRevisionFromRow(row) : null;
  }

  /** All confirmed revisions of a work item, ascending. */
  listWorkItemRevisions(itemId: string): WorkItemRevisionRecord[] {
    const rows = this.db.prepare("SELECT * FROM work_item_revisions WHERE item_id=? ORDER BY revision").all(itemId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.workItemRevisionFromRow(row));
  }

  private insertWorkItemRevision(input: {
    itemId: string; revision: number; planId: string | null; goal: string;
    acceptance: string[]; changeReason: string | null; createdAt: string;
  }): WorkItemRevisionRecord {
    this.db.prepare(`INSERT INTO work_item_revisions(item_id, revision, plan_id, goal, acceptance_json, created_at, change_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(input.itemId, input.revision, input.planId, input.goal, JSON.stringify(input.acceptance), input.createdAt, input.changeReason);
    return { itemId: input.itemId, revision: input.revision, planId: input.planId, goal: input.goal, acceptance: input.acceptance, createdAt: input.createdAt, changeReason: input.changeReason };
  }

  private workItemFromRow(row: Record<string, unknown>): WorkItemRecord {
    return {
      id: String(row.id), projectId: String(row.project_id),
      ownerActor: (row.owner_actor as string | null) ?? null,
      originKind: String(row.origin_kind), originKey: String(row.origin_key),
      title: String(row.title),
      originalRequest: (row.original_request as string | null) ?? null,
      sourceMessageId: (row.source_message_id as string | null) ?? null,
      createdAt: String(row.created_at),
    };
  }

  private workItemRevisionFromRow(row: Record<string, unknown>): WorkItemRevisionRecord {
    return {
      itemId: String(row.item_id), revision: Number(row.revision),
      planId: (row.plan_id as string | null) ?? null,
      goal: String(row.goal),
      acceptance: JSON.parse(String(row.acceptance_json)) as string[],
      createdAt: String(row.created_at),
      changeReason: (row.change_reason as string | null) ?? null,
    };
  }
}
