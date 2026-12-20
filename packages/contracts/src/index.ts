export const TICKET_STATES = [
  "DRAFT",
  "NEEDS_CLARIFICATION",
  "AWAITING_CONFIRMATION",
  "QUEUED",
  "PREPARING",
  "RUNNING",
  "WAITING_USER",
  "WAITING_INPUT",
  "WAITING_TRIGGER",
  "VERIFYING",
  "WAITING_REVIEW",
  "REVIEWING",
  "PAUSED",
  "DELIVERED",
  "PARTIAL",
  "FAILED",
  "CANCELLED",
  "BUDGET_EXHAUSTED",
  "BUDGET_UNMETERED",
  "INTERRUPTED",
] as const;

export type TicketState = (typeof TICKET_STATES)[number];
export type AcceptanceStatus = "PASS" | "FAIL" | "NOT_RUN" | "WAIVED";
export type ModelRole = "Router" | "Worker" | "Reviewer";
export type ExecutorKind = "pi" | "codex" | "claude" | "opencode";
export type ExecutorProfileStatus = "VERIFIED" | "UNVERIFIED" | "UNSUPPORTED";
export type ExecutorPurpose = "worker" | "reviewer";
export * from "./work-items.js";
export * from "./goal-ambiguity.js";
export * from "./stop.js";
export * from "./overall-acceptance.js";
export * from "./notification.js";
export * from "./review.js";
export * from "./annotation.js";

export const CONTROL_PROTOCOL_VERSION = "0.2" as const;
export type ControlProtocolVersion = typeof CONTROL_PROTOCOL_VERSION;

export const SOURCE_KINDS = ["local_panel", "github", "feishu"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export const SOURCE_MODES = ["off", "observe", "auto"] as const;
export type SourceMode = (typeof SOURCE_MODES)[number];

export interface SourceEvent {
  id: string;
  sourceKind: SourceKind;
  sourceInstanceId: string;
  receivedAt: string;
  actor: { id: string; displayName: string };
  requestText: string;
  repositoryHint?: string;
  metadata: Record<string, unknown>;
  externalEventId?: string;
  dedupKey?: string;
  eventType?: string;
  sourceMode?: SourceMode;
}

export interface SourceInboxEvent {
  id: string;
  sourceKind: SourceKind;
  sourceInstanceId: string;
  externalEventId: string;
  externalThreadKey: string;
  eventType: string;
  dedupKey: string;
  receivedAt: string;
  actor: { id: string; displayName: string };
  title: string;
  body: string;
  repositoryHint?: string;
  metadata: Record<string, unknown>;
  payloadDigest: string;
}

export interface SourceCursor {
  sourceKind: SourceKind;
  sourceInstanceId: string;
  stream: string;
  cursor: Record<string, unknown>;
  updatedAt: string;
}

export interface SourceRuntimeSettings {
  sourceKind: SourceKind;
  sourceInstanceId: string;
  enabled: boolean;
  mode: SourceMode;
  filter: Record<string, unknown>;
  updatedAt: string;
}

export interface SourceProgramFilterAudit {
  accepted: boolean;
  ruleId: string;
  reason: string;
  candidateKind: "candidate" | "follow_up" | "ignored";
  targetProjectId: string | null;
  targetThreadId: string | null;
  targetTicketId: string | null;
}

export interface SourceSemanticFilterAudit {
  action: "PROPOSE_TICKET" | "LINK_THREAD" | "IGNORE" | "CLARIFY";
  confidence: number;
  rationale: string;
  goal: string | null;
  suggestedReply: string | null;
  evaluator: string;
}

export interface SourceObservationRecord {
  id: string;
  sourceEventId: string;
  sourceKind: SourceKind;
  sourceInstanceId: string;
  mode: Exclude<SourceMode, "auto">;
  eventType: string;
  wouldAccept: boolean;
  wouldCreateTicket: boolean;
  proposedAction: string;
  rationale: string;
  programDecision: SourceProgramFilterAudit;
  semanticDecision: SourceSemanticFilterAudit | null;
  targetProjectId: string | null;
  targetThreadId: string | null;
  targetTicketId: string | null;
  createdAt: string;
}

export interface SourceEvaluationFailureRecord {
  id: string;
  sourceEventId: string;
  sourceKind: SourceKind;
  sourceInstanceId: string;
  stage: "program" | "semantic" | "persistence" | "release" | "routing";
  error: string;
  createdAt: string;
}

export interface ReleaseApprovalEvidence {
  gateId: string;
  evidencePath: string;
  sha256: string;
}

export interface ReleaseApproval {
  id: string;
  scope: string;
  requiredGateIds: string[];
  evidence: ReleaseApprovalEvidence[];
  approver: string;
  approvedAt: string;
  expiresAt: string | null;
  revokedBy: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  approvalDigest: string;
}

export interface ReleaseApprovalCheck {
  allowed: boolean;
  approval: ReleaseApproval | null;
  missingGateIds: string[];
  reasons: string[];
  checkedAt: string;
}

export interface FollowUpLink {
  id: string;
  parentTicketId: string;
  followUpTicketId: string;
  parentMandateId: string | null;
  parentFinalHead: string | null;
  parentFinalTree: string | null;
  sourceKind: SourceKind;
  sourceInstanceId: string;
  externalThreadKey: string;
  externalEventId: string;
  createdAt: string;
}

export interface SourceActionRecord {
  id: string;
  sourceEventId: string;
  sourceKind: SourceKind;
  sourceInstanceId: string;
  mode: "auto";
  action: "CREATE_TICKET" | "CREATE_FOLLOW_UP" | "DELIVER_FOLLOW_UP" | "IGNORE" | "CLARIFY" | "HOLD";
  rationale: string;
  programDecision: SourceProgramFilterAudit;
  semanticDecision: SourceSemanticFilterAudit | null;
  targetProjectId: string | null;
  targetThreadId: string | null;
  targetTicketId: string | null;
  createdAt: string;
}

export type TriggerState = "QUEUED" | "PROCESSING" | "ROUTED" | "FAILED" | "IGNORED";
export type InputState =
  | "STORED"
  | "ASSIGNED"
  | "DELIVERED"
  | "OBSERVED"
  | "ACTED"
  | "HANDED_BACK"
  | "DROPPED"
  | "EXPIRED"
  | "DELIVERY_FAILED";

export interface Thread {
  id: string;
  sourceKind: SourceEvent["sourceKind"];
  sourceInstanceId: string;
  externalKey: string;
  projectId: string;
  ticketId: string;
  title: string;
  state: "ACTIVE" | "CLOSED";
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface Trigger {
  id: string;
  threadId: string;
  sourceEventId: string;
  ticketId: string;
  dedupKey: string;
  priority: number;
  state: TriggerState;
  attempts: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MailboxInput {
  id: string;
  ticketId: string;
  threadId: string;
  triggerId: string;
  dedupKey: string;
  body: string;
  priority: number;
  state: InputState;
  deliveryAttempt: number;
  deliveryOperationId: string | null;
  deliveryAssignmentId: string | null;
  deliveredAt: string | null;
  observedAt: string | null;
  actedAt: string | null;
  dispositionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Subscription {
  id: string;
  threadId: string;
  ticketId: string;
  active: boolean;
  createdAt: string;
}

export type OutboxState = "PENDING" | "APPROVED" | "DISPATCHED" | "SUCCEEDED" | "FAILED" | "UNKNOWN" | "CANCELLED";
export type OutboxTargetKind =
  | "github_issue_comment"
  | "github_pull_request"
  | "github_git_ref"
  | "feishu_message"
  | "legacy";

export interface OutboxTarget {
  kind: OutboxTargetKind;
  sourceKind: SourceKind;
  sourceInstanceId: string;
  externalThreadKey: string;
  locator: string;
}

export interface OutboxMessage {
  id: string;
  ticketId: string;
  inputId: string | null;
  mandateId: string | null;
  actionKind: string;
  payload: Record<string, unknown>;
  payloadDigest: string;
  target: OutboxTarget;
  targetDigest: string;
  sessionKey: string;
  sequence: number;
  reconciliationKey: string;
  idempotencyKey: string;
  state: OutboxState;
  approvalHash: string | null;
  exactApprovalHash: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  expiresAt: string | null;
  attempts: number;
  receipt: Record<string, unknown> | null;
  lastError: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  cancelledReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RouterSession {
  id: string;
  state: "ACTIVE" | "PAUSED";
  cursor: number;
  summaryVersion: number;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface RouterMessage {
  id: string;
  sessionId: string;
  sequence: number;
  role: "system" | "assistant" | "tool";
  content: Record<string, unknown>;
  createdAt: string;
}

export interface RouterCheckpoint {
  id: string;
  sessionId: string;
  sequence: number;
  cursor: number;
  summary: string;
  summaryVersion: number;
  state: Record<string, unknown>;
  createdAt: string;
}

export type RouterAction =
  | "PROPOSE_TICKET"
  | "IGNORE"
  | "CLARIFY"
  | "LINK_THREAD"
  | "NOTE"
  | "SUGGEST_REPLY"
  | "SUBSCRIBE"
  | "DELIVER_INPUT";

export interface RouterDecision {
  action: RouterAction;
  ticketId: string;
  triggerId: string;
  rationale: string;
  confidence: number;
  proposal?: TaskProposal;
}

export interface FeatureFlags {
  persistentRouter: boolean;
  mailbox: boolean;
  outboxSkeleton: boolean;
  dynamicSubagents: boolean;
  multiWorker: boolean;
  heterogeneousExecutors: boolean;
  codexExecutor: boolean;
  claudeExecutor: boolean;
  opencodeExecutor: boolean;
  teamOrchestrator: boolean;
  externalSources: boolean;
  hindsight: boolean;
  watchdog: boolean;
  remoteDaemon: boolean;
  /** 全局助理 / 项目助理。面板常驻首页，默认开启；可在设置里关闭。 */
  assistant: boolean;
  /** 助理编排：计划、按依赖下发任务与任务统计。默认开启；可在设置里关闭。 */
  assistantOrchestrator: boolean;
}

export interface ExecutorProfileSnapshot {
  profileId: string;
  executorKind: ExecutorKind;
  purpose: ExecutorPurpose;
  riskTier: "standard" | "high";
  requestedModelAlias: string;
  resolvedProvider: string;
  resolvedModelId: string;
  requestedReasoning: string;
  effectiveReasoning: string;
  metered: boolean;
  status: ExecutorProfileStatus;
  adapterVersion: string;
  capabilityHash: string;
}

export interface SystemBudgetUsage {
  daily: { used: number; reserved: number; limit: number };
  weekly: { used: number; reserved: number; limit: number };
  byCategory: Record<string, number>;
  /** 助理的用量算在全系统共用的总额度里（每日、每周上限见上面的 dailyLimit、weeklyLimit），助理没有单独的上限。已用和预留的数字按助理类别（category 为 "assistant"）的记录汇总，只用于显示。 */
  assistant: { daily: { used: number; reserved: number }; weekly: { used: number; reserved: number } };
}

export interface SystemUsageRecord {
  id: number;
  category: string;
  requestId: string;
  attempt: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  simulated: boolean;
  createdAt: string;
}

export interface CommandTemplate {
  id: string;
  label: string;
  executable: string;
  args: string[];
  timeoutMs: number;
  verifyOnDelivery?: boolean | undefined;
  env?: Record<string, string>;
}

export interface ProjectPolicy {
  id: string;
  name: string;
  sourcePath: string;
  policyVersion: string;
  allowedRoots: string[];
  commands: CommandTemplate[];
  activeMinutes: number;
  repairRounds: number;
  /**
   * Widened from the literal 200000. A literal type here was a fourth copy of a number whose declaration
   * lives in apps/server/src/domain/policy.ts, and the copy is what let the two drift. The value a project
   * may carry is still pinned at load time, by a validator built from that same declaration, so this is a
   * type change and not a loosening of what is accepted.
   */
  tokenLimit: number;
  /**
   * The model this project's contracts are bound to. Optional so every existing policy file parses and
   * compiles to byte-identical contracts; when absent the deterministic default applies. Without it the
   * contract could name one model while the broker sent another.
   */
  model?: ModelBinding;
  /**
   * Full-access delivery only: the branch `git push origin` targets after every gate and the read-only
   * Reviewer have passed. Absent means remote publishing is skipped with an explicit event.
   */
  pushBranch?: string;
  /**
   * Environment overrides for the one push (for example HOME or GIT_SSH_COMMAND). It lives only in the
   * mode-0600 project file; values are never copied into a contract, an event or evidence.
   */
  pushEnv?: Record<string, string>;
  /**
   * Full-access delivery only: an operator-configured publish command, run without a shell after the
   * verified delivery. Credentials come from the protected project file, never from the TaskContract.
   */
  publishCommand?: { executable: string; args: string[]; timeoutMs: number; env?: Record<string, string> };
}

export interface ModelBinding {
  provider: string;
  name: string;
}

export interface TaskProposal {
  goal: string;
  audience: string;
  includedScope: string[];
  excludedScope: string[];
  allowedRoots: string[];
  commandIds: string[];
  acceptance: Array<{ id: string; text: string; required: boolean }>;
  risks: string[];
  ambiguities: string[];
  steps: string[];
}

export interface TaskContract {
  schemaVersion: "0.1";
  ticketId: string;
  projectId: string;
  goal: string;
  audience: string;
  includedScope: string[];
  excludedScope: string[];
  allowedRoots: string[];
  commands: CommandTemplate[];
  acceptance: Array<{ id: string; text: string; required: boolean }>;
  baseCommit: string;
  policyVersion: string;
  budget: {
    activeMinutes: number;
    repairRounds: number;
    // Same reasoning as ProjectPolicy.tokenLimit. The fence does not take its ceiling from the contract;
    // it reads the declared policy, so a contract that claims a larger figure cannot widen its own budget.
    tokenLimit: number;
    roleReservations: { Router: number; Worker: number; Reviewer: number };
  };
  // Widened from a single literal: the contract has to be able to state the model that was actually
  // bound to the run, which is what this type previously made impossible to express honestly.
  model: ModelBinding;
  remoteWrite: boolean;
  productionAccess: boolean;
}

export interface Mandate {
  schemaVersion: "0.1";
  mandateId: string;
  ticketId: string;
  contractHash: string;
  approvalHash: string;
  contract: TaskContract;
  confirmedBy: string;
  confirmedAt: string;
  policyVersion: string;
}

export interface BudgetUsage {
  activeMs: number;
  repairRounds: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface SystemBudgetSettings {
  dailyLimit: number;
  weeklyLimit: number;
  backpressureLimit: number;
  batchSize: number;
}

export interface RepairAttempt {
  id: string;
  ticketId: string;
  assignmentId: string;
  round: number;
  finalHead: string;
  failureSignature: string;
  progressDigest: string;
  failureSummary: string;
  createdAt: string;
}

export interface TicketSummary {
  id: string;
  sourceEventId: string;
  projectId: string;
  requestText: string;
  state: TicketState;
  approvalHash: string | null;
  baseCommit: string | null;
  workspacePath: string | null;
  activeAssignmentId: string | null;
  failureReason: string | null;
  usage: BudgetUsage;
  /**
   * Follow-up generations above this Ticket: 0 for a root, n+1 for a Ticket raised from a depth-n parent.
   * Stored rather than computed so the chain limit survives a link row being unresolvable.
   */
  chainHops: number;
  createdAt: string;
  updatedAt: string;
}

export interface TicketDetail extends TicketSummary {
  proposal: TaskProposal | null;
  contract: TaskContract | null;
  contractHash: string | null;
  mandate: Mandate | null;
}

export interface TaskEvent {
  seq: number;
  ticketId: string;
  type: string;
  level: "info" | "warn" | "error" | "success";
  message: string;
  data?: Record<string, unknown>;
  createdAt: string;
}

export interface PendingAction {
  id: string;
  ticketId: string;
  assignmentId: string;
  agentNodeId: string | null;
  workerSlot: string | null;
  leaseGeneration: number;
  approvalHash: string;
  inputDigest: string;
  toolName: string;
  reason: string;
  summary: string;
  state: "PENDING" | "APPROVED" | "DENIED" | "CONSUMED" | "UNKNOWN";
  /** Durable Worker operation identity; historical rows remain non-replayable. */
  decisionOperationId?: string | null;
  decisionRemember?: boolean;
  decidedBy?: string | null;
  decidedAt?: string | null;
  createdAt: string;
}

export interface UsageRecord {
  role: ModelRole;
  ticketId: string;
  mandateId: string | null;
  assignmentId: string | null;
  agentNodeId?: string | null;
  requestId: string;
  attempt: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  simulated: boolean;
  createdAt: string;
}

export interface Assignment {
  id: string;
  ticketId: string;
  mandateId: string;
  leaseGeneration: number;
  workerSlot: string | null;
  state: string;
  sessionPath: string | null;
  sessionCursor: string | null;
  workspaceDigest: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ControlOperationState = "PENDING" | "DISPATCHED" | "ACKNOWLEDGED" | "UNKNOWN" | "FAILED";

/**
 * M5 execution-daemon data contracts (Batch C). The ControlPlane stays the only writer of the control
 * database, so a daemon never sends state: it sends an assignment result bound to a lease generation, and
 * the plane decides whether that generation is still current.
 */
export const DAEMON_STATES = ["REGISTERED", "DRAINING", "OFFLINE", "REMOVED"] as const;
export type DaemonState = (typeof DAEMON_STATES)[number];

export interface ExecutionDaemon {
  id: string;
  displayName: string;
  /** SHA-256 of the daemon's leaf certificate in DER; identity, not a secret. */
  certificateFingerprint: string;
  /** SHA-256 of the issuing CA certificate the plane was configured to trust. */
  caFingerprint: string;
  capabilities: string[];
  /** The smallest assignment payload the daemon may receive; enforced on both ends. */
  minDataPolicyVersion: string;
  state: DaemonState;
  registeredAt: string;
  lastSeenAt: string;
  /** A daemon is only reachable if it dialled out; the plane never dials in. */
  outboundOnly: true;
}

export interface DaemonAssignment {
  id: string;
  ticketId: string;
  mandateId: string;
  leaseGeneration: number;
  projectId: string;
  contractHash: string;
  goal: string;
  allowedRoots: string[];
  acceptance: Array<{ id: string; text: string; required: boolean }>;
  commands: Array<{ id: string; label: string; args: string[]; timeoutMs: number }>;
  budget: { activeMinutes: number; repairRounds: number; tokenLimit: number };
  issuedAt: string;
  expiresAt: string;
}

export interface DaemonEvidenceSubmission {
  assignmentId: string;
  daemonId: string;
  leaseGeneration: number;
  finalHead: string;
  finalTree: string;
  changedFiles: string[];
  checkRuns: Array<{ commandId: string; status: string; exitCode: number; logDigest: string }>;
  report: { summary: string; acceptance: Array<{ id: string; status: string; reason: string }> };
  usage: { input: number; output: number; total: number };
  submissionDigest: string;
  submittedAt: string;
}

export interface ControlOperation {
  id: string;
  kind:
    | "prepare"
    | "start"
    | "resume"
    | "pause"
    | "stop"
    | "deliverInput"
    | "answerPendingAction"
    | "wakeAgent"
    | "verify"
    | "review"
    | "delegateAgent"
    | "cancelAgent"
    | "startJob"
    | "stopJob";
  ticketId: string;
  assignmentId: string | null;
  leaseGeneration: number | null;
  state: ControlOperationState;
  responseJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CheckRun {
  id: string;
  ticketId: string;
  assignmentId: string;
  finalHead: string;
  finalTree: string;
  commandId: string;
  status: Exclude<AcceptanceStatus, "WAIVED">;
  exitCode: number | null;
  logPath: string;
  logSha256: string;
  startedAt: string;
  endedAt: string;
}

export interface EvidenceRecord {
  id: string;
  ticketId: string;
  kind: string;
  path: string;
  sha256: string;
  finalHead: string | null;
  finalTree: string | null;
  checkRunId: string | null;
  valid: boolean;
  createdAt: string;
}

export interface ReviewerReport {
  schemaVersion: "0.1";
  ticketId: string;
  finalHead: string;
  finalTree: string;
  checkRunIds: string[];
  overall: Exclude<AcceptanceStatus, "WAIVED">;
  acceptance: Array<{ id: string; status: Exclude<AcceptanceStatus, "WAIVED">; reason: string }>;
  issues: Array<{ severity: "low" | "medium" | "high"; path?: string; detail: string }>;
}

export interface WorkerPendingAction {
  id: string;
  toolName: string;
  reason: string;
  summary: string;
  inputDigest: string;
}

export interface ExecutorUsageSnapshot {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface WorkerStatus {
  assignmentId: string;
  leaseGeneration: number;
  executor?: ExecutorKind;
  profileId?: string | null;
  executorUsage?: ExecutorUsageSnapshot | null;
  state: "IDLE" | "PREPARING" | "RUNNING" | "WAITING_USER" | "COMPLETED" | "REVIEW_COMPLETED" | "FAILED" | "STOPPED";
  sessionPath: string | null;
  sessionCursor: string | null;
  pendingActions: WorkerPendingAction[];
  inputStates: Array<{ id: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>;
  assistantText: string | null;
  error: string | null;
}

export type AgentMode = "read_only" | "write";
export type AgentRole = "standard" | "coordinator";
export type AgentCapability =
  | "context:read"
  | "team:plan"
  | "team:status"
  | "delivery:request"
  | "agent:delegate:read_only"
  | "agent:delegate:write"
  | "workspace:write"
  | "command:run";
export type AgentNodeState =
  | "STARTING"
  | "RUNNING"
  | "WAITING_CHILD"
  | "COMPLETED"
  | "INTERRUPTED"
  | "FAILED"
  | "CANCELLED";

export interface AgentMergeRecord {
  baselineDigest: string;
  childWorkspaceDigest: string;
  parentBeforeDigest: string;
  parentAfterDigest: string;
  changedFiles: string[];
  deletedFiles: string[];
}

export interface AgentReport {
  schemaVersion: "0.1";
  agentNodeId: string;
  parentAgentId: string | null;
  ticketId: string;
  assignmentId: string;
  executor: ExecutorKind;
  profileId: string | null;
  sessionPath: string | null;
  sessionCursor: string | null;
  baselineHead: string | null;
  workspaceDigest: string;
  mode: AgentMode;
  goal: string;
  summary: string;
  evidence: string[];
  failures: string[];
  questions: string[];
  recommendations: string[];
  changedFiles: string[];
  merge?: AgentMergeRecord;
  usage: BudgetUsage["tokens"];
  createdAt: string;
}

export interface AgentNode {
  id: string;
  ticketId: string;
  parentAgentId: string | null;
  parentAssignmentId: string;
  workerSlot: string;
  mode: AgentMode;
  role: AgentRole;
  executor: ExecutorKind;
  profileId: string | null;
  profile: ExecutorProfileSnapshot | null;
  selfCapabilities: AgentCapability[];
  delegationCapabilities: AgentCapability[];
  capabilityHash: string;
  depth: number;
  leaseGeneration: number;
  goal: string;
  state: AgentNodeState;
  allowedRoots: string[];
  sessionPath: string | null;
  sessionCursor: string | null;
  workspacePath: string | null;
  workspaceDigest: string | null;
  baselineHead: string | null;
  report: AgentReport | null;
  error: string | null;
  /**
   * When this node reached a terminal state, and on what basis. Both are null for nodes that were already
   * terminal before the column existed, and for nodes that are not terminal at all. The pair exists because
   * S24 caught two modules reaching opposite terminal verdicts for the same node with no record of which
   * decision stood.
   */
  // Optional on the type, always written by the Store: making these required would have meant editing every
  // AgentNode fixture in the tree for no safety gain, since the authority that matters is the writer.
  adjudicatedAt?: string | null;
  adjudicationBasis?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TeamPlanState =
  | "ACTIVE"
  | "READY_FOR_FINALIZATION"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELLED"
  | "INTERRUPTED";
export type TeamStepState =
  | "PLANNED"
  | "WAITING_DEPENDENCY"
  | "READY"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELLED"
  | "INTERRUPTED";
export type TeamStepPurpose = "implementation" | "review" | "verification" | "analysis";

export interface TeamPlanSubmission {
  goal: string;
  steps: Array<{
    key: string;
    name: string;
    goal: string;
    executor: ExecutorKind;
    profileId: string;
    mode: AgentMode;
    purpose: TeamStepPurpose;
    required?: boolean;
    dependsOn?: string[];
    acceptance?: string[];
    maxAttempts?: number;
  }>;
}

export interface TeamStep {
  id: string;
  planId: string;
  ticketId: string;
  ordinal: number;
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
  state: TeamStepState;
  attempt: number;
  maxAttempts: number;
  candidateDigest: string | null;
  agentNodeId: string | null;
  resultDigest: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamPlan {
  id: string;
  schemaVersion: "0.1";
  ticketId: string;
  assignmentId: string;
  rootAgentId: string;
  mandateId: string;
  version: number;
  goal: string;
  state: TeamPlanState;
  repairRound: number;
  maxRepairRounds: number;
  planDigest: string;
  steps: TeamStep[];
  createdAt: string;
  updatedAt: string;
}

export interface ExecutorRun {
  id: string;
  planId: string;
  stepId: string;
  attempt: number;
  agentNodeId: string;
  executor: ExecutorKind;
  profileId: string;
  profile: ExecutorProfileSnapshot;
  state: TeamStepState;
  inputCandidateDigest: string | null;
  outputCandidateDigest: string | null;
  resultDigest: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamCompletionState {
  ready: boolean;
  planId: string | null;
  state: TeamPlanState | "ABSENT";
  reason: string;
}

export type BackgroundJobState =
  | "QUEUED"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "TIMED_OUT"
  | "STOPPED";

export interface BackgroundJob {
  id: string;
  ticketId: string;
  agentNodeId: string;
  assignmentId: string;
  workerSlot: string;
  commandId: string;
  commandDigest: string;
  state: BackgroundJobState;
  pid: number | null;
  logPath: string;
  logSha256: string | null;
  timeoutAt: string;
  startedAt: string | null;
  endedAt: string | null;
  exitCode: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type MemoryObjectType = "ticket" | "event" | "evidence" | "check_run" | "review_report";
export type MemoryDataCategory = "task" | "evidence" | "review" | "incident";
export type MemoryActorRole = "Administrator" | "Router" | "Worker" | "Reviewer" | "Watchdog";

export interface MemoryChainStep {
  sequence: number;
  type: MemoryObjectType;
  id: string;
  digest: string;
}

export interface MemoryRef {
  id: string;
  schemaVersion: "0.1";
  projectId: string;
  ticketId: string | null;
  threadId: string | null;
  actor: MemoryActorRole;
  dataCategory: MemoryDataCategory;
  summary: string;
  chain: MemoryChainStep[];
  objectDigest: string;
  createdAt: string;
}

export interface MemoryRecallScope {
  /**
   * 查询范围。"project"（默认，按 projectId 查一个项目）或 "user"（全局，跨项目；仅 actor=Administrator
   * 可用，此时不按 projectId 过滤）。缺省等同于 "project"，所以现有调用不受影响。
   */
  scope?: "project" | "user";
  projectId: string;
  actor: MemoryActorRole;
  ticketId?: string | null;
  threadId?: string | null;
  dataCategory?: MemoryDataCategory;
  limit?: number;
}

export interface ChainValidation {
  refId: string;
  valid: boolean;
  brokenAtSequence: number | null;
  reason: string | null;
}

export interface RecallItem {
  ref: MemoryRef;
  validation: ChainValidation;
  content: string;
  trust: "UNTRUSTED_CONTEXT";
}

/**
 * One durable statement that events up to throughSeq were summarised (M4-B, gate S31). nextCursor is
 * where an unsummarised read resumes; the token cost of producing the summary is bound to a usage
 * request so a retry cannot be accounted twice.
 */
export interface MemoryCompaction {
  id: string;
  schemaVersion: "0.1";
  projectId: string;
  ticketId: string;
  fromCursor: number;
  throughSeq: number;
  nextCursor: number;
  summary: string;
  summarySha256: string;
  sourceRefId: string | null;
  usageRequestId: string;
  usageAttempt: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  model: string;
  createdAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
}

/**
 * Shapes for a semantic memory provider behind the MemoryPort boundary (M4-C). Only the data contract
 * lives here: the HTTP routes of any concrete provider must come from the pinned donor source at
 * vectorize-io/hindsight@535eb6d7, not from recollection, so no adapter endpoints are declared.
 */
export interface SemanticMemoryHealth {
  provider: string;
  available: boolean;
  reason: string | null;
  observedAt: string;
}

export interface SemanticMemoryRetainInput {
  projectId: string;
  ticketId: string | null;
  dataCategory: MemoryDataCategory;
  summary: string;
  sourceRefId: string;
  /** 共享 bank 中写入者的角色（助理或执行者）；项目 bank 的写入可以不带。 */
  role?: "assistant" | "executor";
  /** Credentials and out-of-scope content are excluded by the caller; retain never receives them. */
  expiresAt?: string | null;
}

export interface SemanticMemoryRecord {
  externalId: string;
  projectId: string;
  summary: string;
  sourceRefId: string | null;
  score: number | null;
}

export interface SemanticMemoryDeleteResult {
  requestedId: string;
  /** Deletion is only proven by reading the provider back; an accepted request alone is not proof. */
  verified: boolean;
  evidence: Record<string, unknown>;
  requestedAt: string;
}

export type MemoryPortDecision =
  | { proceed: true; reason: string }
  | { proceed: false; reason: string; pause: boolean };

export interface CompactionPlan {
  ticketId: string;
  projectId: string;
  fromCursor: number;
  throughSeq: number;
  eventCount: number;
  events: Array<{ seq: number; type: string; at: string }>;
}

export type IncidentKind = "LOOP" | "STALL" | "DRIFT" | "EXCESSIVE_WAIT" | "ANOMALY";
export type IncidentSeverity = "low" | "medium" | "high";
export type IncidentStatus = "OPEN" | "ACKNOWLEDGED" | "CLOSED";

export interface Incident {
  id: string;
  schemaVersion: "0.1";
  ticketId: string;
  kind: IncidentKind;
  severity: IncidentSeverity;
  summary: string;
  evidenceRefId: string | null;
  status: IncidentStatus;
  safePaused: boolean;
  snapshotDigest: string;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
}

export interface WatchdogSignal {
  kind: IncidentKind;
  severity: IncidentSeverity;
  summary: string;
  evidence: Record<string, unknown>;
}

export interface WatchdogReport {
  schemaVersion: "0.1";
  observedAt: string;
  snapshotDigest: string;
  signals: Array<WatchdogSignal & { ticketId: string }>;
  incidents: Incident[];
  recommendations: string[];
}

export interface AgentWorkerStatus {
  agentNodeId: string;
  ticketId: string;
  assignmentId: string;
  leaseGeneration: number;
  state: AgentNodeState;
  sessionPath: string | null;
  sessionCursor: string | null;
  assistantText: string | null;
  error: string | null;
}

export interface WorkerJobStatus {
  jobId: string;
  state: Exclude<BackgroundJobState, "QUEUED">;
  pid: number | null;
  logPath: string;
  logSha256: string | null;
  exitCode: number | null;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export * from "./canonical.js";

/**
 * 助理会话。"global" 的会话可以跨项目回忆，project_id 为 null；"project" 的会话绑定一个已注册项目。
 */
export interface AssistantSession {
  id: string;
  scope: "global" | "project";
  projectId: string | null;
  actor: string;
  title: string;
  state: "ACTIVE" | "CLOSED";
  createdAt: string;
  updatedAt: string;
}

/**
 * 助理会话里的一条消息。kind 说明这条消息是什么：
 * text（普通回复）、task_created（助理建了一张工单，ticketId 指向它）、follow_up（把一句话追加进了某张工单）、
 * brief（项目汇总）、error（出错时的说明）。
 */
export interface AssistantMessage {
  id: string;
  sessionId: string;
  sequence: number;
  role: "user" | "assistant" | "system";
  kind: "text" | "task_created" | "follow_up" | "brief" | "error";
  content: string;
  ticketId: string | null;
  contextDigest: string;
  idempotencyKey: string | null;
  usage: { input: number; output: number; total: number } | null;
  createdAt: string;
}

/** 零 token 的项目汇总（纯数据库聚合，不调用模型）。 */
export interface ProjectBrief {
  projectId: string | null;
  generatedAt: string;
  /** 活跃工单及状态。 */
  activeTickets: Array<{ ticketId: string; title: string; state: TicketState }>;
  awaitingConfirmation: number;
  needsClarification: number;
  pendingActions: Array<{ id: string; ticketId: string; toolName: string; summary: string }>;
  recentCheckRuns: Array<{ ticketId: string; checkId: string; status: string; createdAt: string }>;
  recentReviews: Array<{ ticketId: string; verdict: string }>;
  delivered: Array<{ ticketId: string; title: string; deliveredAt: string; artifactLinks: string[] }>;
  policy: Array<{ projectId: string; allowedRoots: string[]; commandIds: string[] }>;
  openIncidents: Array<{ id: string; severity: string; summary: string }>;
}

/** 助理判断用户这句话想做什么（每条用户消息最多调用一次模型得到的结构化结果）。 */
export interface AssistantIntent {
  intent: "new_task" | "follow_up" | "question";
  projectId?: string;
  ticketId?: string;
  requestText?: string;
  question?: string;
}

export type AssistantPlanStatus = "ACTIVE" | "COMPLETED" | "FAILED" | "CANCELLED";
export type AssistantStepStatus =
  | "PENDING" | "READY" | "AWAITING_APPROVAL" | "WAITING_CLARIFICATION" | "RUNNING" | "SUCCEEDED" | "FAILED" | "SKIPPED";
export type AssistantStepPurpose = "implementation" | "analysis" | "verification";

/** 助理整理出的一个计划：步骤按依赖顺序由既有工单/审批/调度通道执行。 */
export interface AssistantPlan {
  id: string;
  sessionId: string;
  projectId: string;
  actor: string;
  title: string;
  summary: string;
  status: AssistantPlanStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantPlanStep {
  id: string;
  planId: string;
  seq: number;
  stepKey: string;
  title: string;
  instruction: string;
  purpose: AssistantStepPurpose;
  dependsOn: string[];
  status: AssistantStepStatus;
  ticketId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 计划状态迁移的追加式记录（事件溯源，可回放）。 */
export interface AssistantPlanEvent {
  seq: number;
  planId: string;
  stepId: string | null;
  ticketId: string | null;
  type: string;
  actor: string;
  detail: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

/** 助理任务统计：只读聚合，不含任何模型调用。 */
export interface AssistantTaskStats {
  generatedAt: string;
  projectId: string | null;
  tickets: {
    total: number;
    byState: Record<string, number>;
    active: number;
    delivered: number;
    failed: number;
    createdLast7Days: number;
    deliveredLast7Days: number;
  };
  plans: {
    total: number;
    active: number;
    completed: number;
    failed: number;
    cancelled: number;
    stepsByStatus: Record<string, number>;
  };
  assistant: {
    sessions: number;
    messages: number;
    userMessages: number;
    callsToday: number;
    callsLast7Days: number;
    tokensToday: number;
    tokensLast7Days: number;
  };
  byProject: Array<{
    projectId: string;
    tickets: number;
    active: number;
    delivered: number;
    failed: number;
    plans: number;
  }>;
}
