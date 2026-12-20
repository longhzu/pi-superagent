// P0-053: the read-only state model inside the existing assistant page. One reducer owns the
// server home, the current list page, pagination, staleness/offline state, the selected focus,
// the draft and the reading position. Components never keep private copies of this state and
// never recompute progress or statistics: every number and label comes from the server DTOs.

import type { WorkItemHomeResponse, WorkItemSummary, WorkItemDetailResponse } from "@superagent/contracts";

export interface AssistantListQuery {
  metric: "created" | "accepted" | "participated" | "current";
  period: "today" | "week" | "lastWeek" | "month" | "custom";
  role: "owner" | "participant" | "project";
  state?: string;
}

export interface AssistantListState {
  snapshot: string;
  total: number;
  items: WorkItemSummary[];
  nextCursor: string | null;
  /** The query the page belongs to; a response for another scope is dropped, not merged. */
  scopeKey: string;
}

export interface AssistantHomeState {
  status: "idle" | "loading" | "ready" | "stale" | "offline";
  home: WorkItemHomeResponse | null;
  list: AssistantListState | null;
  /** The query the current list page belongs to; drills replace it. */
  listQuery: AssistantListQuery | null;
  /** On-demand detail for the selected item; null when no drawer is open. */
  detail: WorkItemDetailResponse | null;
  detailLoading: boolean;
  detailError: string | null;
  /** The last successful sync, kept visible while stale or offline. */
  lastSyncedAt: string | null;
  focusId: string | null;
  draft: string;
  /** Explicitly-seen position for the current scope; polling never raises it. */
  seenSeq: number;
  error: string | null;
}

export type AssistantHomeEvent =
  | { type: "loadStarted"; scopeKey: string }
  | { type: "homeLoaded"; home: WorkItemHomeResponse; scopeKey: string }
  | { type: "listLoaded"; page: { snapshot: string; total: number; items: WorkItemSummary[]; nextCursor: string | null }; scopeKey: string; query?: AssistantListQuery }
  | { type: "listAppended"; page: { snapshot: string; total: number; items: WorkItemSummary[]; nextCursor: string | null }; scopeKey: string }
  | { type: "listFailed"; message: string; scopeKey: string }
  | { type: "stale"; scopeKey: string }
  | { type: "offline"; scopeKey: string }
  | { type: "recovered"; scopeKey: string }
  | { type: "failed"; message: string; scopeKey: string }
  | { type: "focusSelected"; focusId: string | null; scopeKey: string }
  | { type: "draftChanged"; draft: string }
  | { type: "seenUpdated"; seenSeq: number; scopeKey: string }
  | { type: "detailLoaded"; detail: WorkItemDetailResponse; scopeKey: string }
  | { type: "detailFailed"; message: string; scopeKey: string }
  | { type: "detailCleared"; scopeKey: string }
  | { type: "scopeChanged"; scopeKey: string };

export const initialAssistantHomeState: AssistantHomeState = {
  status: "idle", home: null, list: null, listQuery: null, detail: null, detailLoading: false,
  detailError: null, lastSyncedAt: null, focusId: null, draft: "", seenSeq: 0, error: null,
};

/**
 * Pure transition table. Rules:
 * - a response for an older scope is dropped (scopeKey mismatch) and never merged into the view;
 * - a 409 (stale) clears the incompatible list page but keeps the last successful home visible;
 * - offline keeps the last successful result and its timestamp;
 * - polling (homeLoaded/listLoaded) never changes the selected focus or the seen position;
 * - only seenUpdated raises seenSeq, and only upwards.
 */
export function assistantHomeReducer(state: AssistantHomeState, event: AssistantHomeEvent): AssistantHomeState {
  switch (event.type) {
    case "scopeChanged":
      // Switching scope clears everything visible from the previous scope immediately.
      return { ...initialAssistantHomeState, status: "loading", draft: state.draft };
    case "loadStarted":
      return { ...state, status: "loading", error: null };
    case "homeLoaded":
      // A late response for another scope is dropped, never merged into the current view.
      if (state.home !== null && event.scopeKey !== state.home.scopeKey) return state;
      return {
        ...state,
        status: "ready",
        home: event.home,
        lastSyncedAt: new Date().toISOString(),
        focusId: state.focusId,
        seenSeq: Math.max(state.seenSeq, event.home.seenSeq),
        error: null,
      };
    case "listLoaded":
      // A list response for another scope is dropped, never merged into the current view.
      if (state.home !== null && event.scopeKey !== state.home.scopeKey) return state;
      return {
        ...state,
        ...(state.status === "stale" ? { status: "ready" as const } : {}),
        list: { ...event.page, scopeKey: event.scopeKey },
        listQuery: event.query ?? state.listQuery,
        lastSyncedAt: new Date().toISOString(),
      };
    case "listAppended": {
      if (!state.list || state.list.scopeKey !== event.scopeKey) return state;
      // Append without duplicates; a mismatched snapshot replaces instead of mixing pages.
      const existing = new Set(state.list.items.map((item) => item.id));
      const additions = event.page.items.filter((item) => !existing.has(item.id));
      return {
        ...state,
        list: {
          snapshot: event.page.snapshot,
          total: event.page.total,
          items: [...state.list.items, ...additions],
          nextCursor: event.page.nextCursor,
          scopeKey: event.scopeKey,
        },
      };
    }
    case "listFailed":
      // A transport or server error is not evidence that the cursor changed. Do not recursively
      // refetch it; drop the incompatible list and let the operator retry explicitly.
      return {
        ...state,
        ...(state.status === "stale" ? { status: "ready" as const } : {}),
        list: null,
        listQuery: null,
        error: event.message,
      };
    case "stale":
      // 409: the list page is incompatible; the last successful home stays visible as stale.
      return { ...state, status: "stale", list: null, error: null };
    case "offline":
      return { ...state, status: "offline" };
    case "recovered":
      return { ...state, status: "loading", error: null };
    case "failed":
      return { ...state, status: state.home ? "ready" : "idle", error: event.message };
    case "focusSelected":
      return { ...state, focusId: event.focusId };
    case "draftChanged":
      return { ...state, draft: event.draft };
    case "seenUpdated":
      return { ...state, seenSeq: Math.max(state.seenSeq, event.seenSeq) };
    case "detailLoaded":
      return { ...state, detail: event.detail, detailLoading: false, detailError: null };
    case "detailFailed":
      return { ...state, detailLoading: false, detailError: event.message };
    case "detailCleared":
      return { ...state, detail: null, detailLoading: false, detailError: null };
    default:
      return state;
  }
}
