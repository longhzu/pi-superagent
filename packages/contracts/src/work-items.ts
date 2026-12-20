// P0 shared DTOs for the assistant home / work-item ledger (01-ARCHITECTURE.md section 6).
// Transport contract only: no SQL, no state priority, no DB rows, no absolute local paths.
// Consumers: apps/server/src/assistant/*, apps/server/src/app.ts, apps/web/src/*.

/** The unique state of a WorkItem after backend normalization (architecture section 5 order). */
export const WORK_ITEM_STATES = [
  "ACCEPTED",
  "CANCELLED",
  "NEEDS_YOU",
  "BLOCKED",
  "ACTIVE",
  "QUEUED",
] as const;
export type WorkItemState = (typeof WORK_ITEM_STATES)[number];

/** Which slice of the ledger a list query covers. */
export const WORK_ITEM_ROLES = ["owner", "participant", "project"] as const;
export type WorkItemRole = (typeof WORK_ITEM_ROLES)[number];

/** Period bucket for statistics; boundaries are computed server-side in Asia/Shanghai. */
export const WORK_ITEM_PERIODS = ["today", "week", "lastWeek", "month", "custom"] as const;
export type WorkItemPeriod = (typeof WORK_ITEM_PERIODS)[number];

/** Which number a list is drilled into. */
export const WORK_ITEM_METRICS = ["created", "accepted", "participated", "current"] as const;
export type WorkItemMetric = (typeof WORK_ITEM_METRICS)[number];

/** Origin of a work item, recorded so replays of the same source message stay one item. */
export const WORK_ITEM_ORIGIN_KINDS = ["assistant_plan", "source_event", "task", "manual"] as const;
export type WorkItemOriginKind = (typeof WORK_ITEM_ORIGIN_KINDS)[number];

/** How a ticket attaches to an item revision. */
export const WORK_ITEM_TICKET_ROLES = ["standalone", "step", "integration"] as const;
export type WorkItemTicketRole = (typeof WORK_ITEM_TICKET_ROLES)[number];

/** A step of the current confirmed revision. */
export interface WorkItemStep {
  stepId: string;
  stepKey: string;
  title: string;
  /** Only the latest valid attempt with still-valid delivery evidence counts as done. */
  done: boolean;
  ticketIds: string[];
  blockers: string[];
}

/** A safe reference to evidence the actor may view; downloads reuse the authenticated Pi endpoint. */
export interface WorkItemEvidenceRef {
  ref: string;
  kind: "delivery" | "check" | "review" | "event";
  /** False once invalidated (e.g. delivery withdrawn); still visible in history, not current. */
  valid: boolean;
  at: string;
}

/** One timeline entry; activities are facts, never model reasoning or full logs. */
export interface WorkItemActivity {
  seq: number;
  kind: string;
  actor: string | null;
  at: string;
  summary: string;
}

/** Summary of one work item as shown in lists and the focus card. */
export interface WorkItemSummary {
  id: string;
  title: string;
  projectId: string;
  revision: number;
  state: WorkItemState;
  phase: string | null;
  /** null when the item has no steps; never a time/token percentage. */
  done: number | null;
  total: number | null;
  runningCount: number;
  lastFact: string | null;
  factAt: string | null;
  currentAction: string | null;
  nextAction: string | null;
  nextActor: string | null;
  blockers: string[];
  pendingDecisionCount: number;
  evidenceRefs: string[];
  createdAt: string;
  /** Optional honest note, e.g. "已停止后续安排，仍有 N 项在执行"; null when absent. */
  note?: string | null;
}

/** GET /api/assistant/home focus payload (null focus when there is no item). */
export type WorkItemFocus = WorkItemSummary;

export interface WorkItemCounts {
  created: number;
  accepted: number;
  participated: number;
  active: number;
  needsYou: number;
  blocked: number;
  queued: number;
}

/** A change since the last seen position ("离开后变化"). */
export interface WorkItemChange {
  itemId: string;
  title: string;
  kind: string;
  at: string;
  summary: string;
}

/** A real, actionable pending decision for this actor. */
export interface WorkItemDecision {
  decisionId: string;
  itemId: string;
  title: string;
  kind: "clarification" | "approval" | "release";
  at: string;
}

export interface WorkItemHomeResponse {
  asOf: string;
  timezone: "Asia/Shanghai";
  scopeKey: string;
  snapshot: string;
  seenSeq: number;
  /** "complete" or a partial-coverage marker when backfill has not finished. */
  coverage: string;
  focus: WorkItemFocus | null;
  counts: WorkItemCounts;
  changes: WorkItemChange[];
  decisions: WorkItemDecision[];
}

/** One page of a work-item list. */
export interface WorkItemListPage {
  snapshot: string;
  total: number;
  items: WorkItemSummary[];
  nextCursor: string | null;
}

/** GET /api/assistant/work-items/:id detail payload. */
export interface WorkItemDetailResponse {
  item: WorkItemSummary;
  originalRequest: string | null;
  revision: {
    revision: number;
    goal: string;
    acceptance: string[];
    createdAt: string;
    changeReason: string | null;
  } | null;
  steps: WorkItemStep[];
  activities: WorkItemActivity[];
  evidence: WorkItemEvidenceRef[];
  nextCursor: string | null;
}

/** POST /api/assistant/read-cursor request. */
export interface WorkItemReadCursorRequest {
  scopeKey: string;
  seenSeq: number;
  snapshot: string;
}

/** Stable error codes mapped to HTTP status by the API layer. */
export const WORK_ITEM_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "FEATURE_DISABLED",
  "FORBIDDEN",
  "NOT_FOUND",
  "SNAPSHOT_STALE",
  "UNAVAILABLE",
] as const;
export type WorkItemErrorCode = (typeof WORK_ITEM_ERROR_CODES)[number];

export interface WorkItemErrorResponse {
  error: { code: WorkItemErrorCode; message: string };
}

/** HTTP status each error code maps to (409 for SNAPSHOT_STALE, 400/401/403/404/503 otherwise). */
export const WORK_ITEM_ERROR_STATUS: Record<WorkItemErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  FEATURE_DISABLED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  SNAPSHOT_STALE: 409,
  UNAVAILABLE: 503,
};
