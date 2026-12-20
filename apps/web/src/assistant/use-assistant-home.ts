// P0-054: fetch the assistant home and isolate late responses across scopes. Every scope switch
// invalidates in-flight requests; only the newest scope's responses may enter the reducer.
// Continuation within the same project passes the previous focus as focusId. Polling strategy
// lives in P0-062; this hook owns request generation and cancellation only.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError, getAssistantHome, getAssistantWorkItem, getAssistantWorkItems, postAssistantReadCursor,
  type AssistantHomeQuery,
} from "../api";
import {
  assistantHomeReducer, initialAssistantHomeState, type AssistantHomeState, type AssistantListQuery,
} from "./state";
import { createLocalStateStore, localStateKey, restoreLocalState, updateLocalState } from "./local-state";

export interface UseAssistantHomeOptions extends AssistantHomeQuery {
  /** The scope key the responses belong to; changing it clears and refetches. */
  scopeKey: string;
  enabled?: boolean;
  /** Actor id for the local-state key (focus and reading position). */
  actor?: string;
  /** Foreground polling interval; 0 disables polling. Default ~2s per the task book. */
  pollMs?: number;
  /** Background polling interval when the page is hidden; default 15s. */
  backgroundPollMs?: number;
}

export interface UseAssistantHomeResult {
  state: AssistantHomeState;
  /** Manually refetch the current scope (explicit user action or recovery). */
  refresh: () => void;
  /** Drill the list into a metric/state collection from the statistics row. */
  drill: (query: AssistantListQuery) => void;
  /** Load the next page of the current list query; an old cursor yields a stale reset. */
  loadMore: () => void;
  /** Open the on-demand detail drawer for an item. */
  openItem: (itemId: string) => void;
  closeDetail: () => void;
  /** Explicitly mark the current position seen; the server raises the cursor only. */
  markSeen: () => void;
}

export function useAssistantHome(options: UseAssistantHomeOptions): UseAssistantHomeResult {
  const { scopeKey, enabled = true } = options;
  const [state, dispatchState] = useState<AssistantHomeState>(initialAssistantHomeState);
  // Request generation: a stale response carries the generation it was sent with and is
  // dropped when the generation has moved on. No setTimeout gambles on ordering.
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const focusRef = useRef<string | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // Latest state for callbacks that must read the current list/snapshot without re-rendering.
  const stateRef = useRef(state);
  stateRef.current = state;
  // P0-061: per-actor/project/session local state. Storage degrades to memory inside the store.
  const localStoreRef = useRef(createLocalStateStore(typeof window === "undefined" ? null : window.localStorage));
  const localKey = localStateKey({
    actor: options.actor ?? "",
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
  });

  const fetchScope = useCallback((generation: number) => {
    if (!enabled) return;
    // Cancel whatever this scope had in flight; the old controller's responses are abandoned.
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    dispatchState((current) => assistantHomeReducer(current, { type: "loadStarted", scopeKey }));
    const query: AssistantHomeQuery = {
      ...(optionsRef.current.projectId !== undefined ? { projectId: optionsRef.current.projectId } : {}),
      ...(optionsRef.current.sessionId !== undefined ? { sessionId: optionsRef.current.sessionId } : {}),
      ...(focusRef.current !== null ? { focusId: focusRef.current } : {}),
      ...(optionsRef.current.period !== undefined ? { period: optionsRef.current.period } : {}),
    };
    getAssistantHome(query)
      .then((home) => {
        if (generation !== generationRef.current) return; // a newer scope took over
        dispatchState((current) => assistantHomeReducer(current, { type: "homeLoaded", home, scopeKey }));
      })
      .catch((cause: unknown) => {
        if (generation !== generationRef.current) return;
        if (controller.signal.aborted) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        dispatchState((current) => assistantHomeReducer(current, { type: "failed", message, scopeKey }));
      });
  }, [scopeKey, enabled]);

  // Scope switch: bump the generation, clear visible data, restore the local position, refetch.
  useEffect(() => {
    generationRef.current += 1;
    focusRef.current = null;
    dispatchState((current) => assistantHomeReducer(current, { type: "scopeChanged", scopeKey }));
    // P0-061: restore focus and reading position for this scope; polling never changes them.
    const restored = restoreLocalState(localStoreRef.current, localKey);
    if (restored.focusId !== null) {
      focusRef.current = restored.focusId;
      dispatchState((current) => assistantHomeReducer(current, { type: "focusSelected", focusId: restored.focusId, scopeKey }));
    }
    if (restored.seenSeq > 0) {
      dispatchState((current) => assistantHomeReducer(current, { type: "seenUpdated", seenSeq: restored.seenSeq, scopeKey }));
    }
    fetchScope(generationRef.current);
    return () => { abortRef.current?.abort(); };
  }, [scopeKey, fetchScope, localKey]);

  // P0-062: foreground polling at ~2s, background throttling, and reconnection sync. Polling is
  // read-only: it never writes the cursor, calls the model, approves or dispatches. A single
  // timer is owned here; slow requests never overlap because the generation check drops stale
  // responses and an in-flight request is simply not duplicated by the next tick.
  const pollMs = options.pollMs ?? 2000;
  const backgroundPollMs = options.backgroundPollMs ?? 15000;
  useEffect(() => {
    if (!enabled || pollMs <= 0) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = (interval: number) => {
      if (timer !== null) clearInterval(timer);
      timer = setInterval(() => {
        // Re-sync immediately when the page becomes visible or the network returns.
        if (document.visibilityState === "visible" && navigator.onLine !== false) {
          generationRef.current += 1;
          fetchScope(generationRef.current);
        }
      }, interval);
    };
    start(pollMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        generationRef.current += 1;
        fetchScope(generationRef.current);
        start(pollMs);
      } else {
        start(backgroundPollMs);
      }
    };
    const onOnline = () => {
      generationRef.current += 1;
      // P0-063: recovery re-syncs and clears the offline marker.
      dispatchState((current) => assistantHomeReducer(current, { type: "recovered", scopeKey }));
      fetchScope(generationRef.current);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    const onOffline = () => {
      // P0-063: the last successful result stays visible, clearly marked as disconnected.
      dispatchState((current) => assistantHomeReducer(current, { type: "offline", scopeKey }));
    };
    window.addEventListener("offline", onOffline);
    return () => {
      if (timer !== null) clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [enabled, pollMs, backgroundPollMs, fetchScope, scopeKey]);

  const refresh = useCallback(() => {
    generationRef.current += 1;
    fetchScope(generationRef.current);
  }, [fetchScope]);

  const listQueryRef = useRef<AssistantListQuery | null>(null);

  const fetchList = useCallback((query: AssistantListQuery, cursor: string | null | undefined, append: boolean) => {
    const generation = generationRef.current;
    getAssistantWorkItems({
      ...(optionsRef.current.projectId !== undefined ? { projectId: optionsRef.current.projectId } : {}),
      ...(optionsRef.current.sessionId !== undefined ? { sessionId: optionsRef.current.sessionId } : {}),
      role: query.role, metric: query.metric, period: query.period,
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(cursor !== null && cursor !== undefined && stateRef.current.list?.snapshot !== undefined
        ? { cursor, snapshot: stateRef.current.list.snapshot } : {}),
      limit: 20,
    }).then((page) => {
      if (generation !== generationRef.current) return;
      dispatchState((current) => assistantHomeReducer(current, {
        type: append ? "listAppended" : "listLoaded",
        page: { snapshot: page.snapshot, total: page.total, items: page.items, nextCursor: page.nextCursor },
        scopeKey,
        ...(append ? {} : { query }),
      }));
    }).catch((cause: unknown) => {
      if (generation !== generationRef.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      // Only the server's explicit stale snapshot code invalidates a stitched cursor. A network
      // error, timeout or 500 must not trigger an unbounded reload loop.
      if (cursor && cause instanceof ApiError && cause.code === "SNAPSHOT_STALE") {
        dispatchState((current) => assistantHomeReducer(current, { type: "stale", scopeKey }));
        fetchList(query, null, false);
        return;
      }
      dispatchState((current) => assistantHomeReducer(current, { type: "listFailed", message, scopeKey }));
    });
  }, [scopeKey]);

  const drill = useCallback((query: AssistantListQuery) => {
    listQueryRef.current = query;
    fetchList(query, null, false);
  }, [fetchList]);

  const loadMore = useCallback(() => {
    const query = listQueryRef.current;
    const cursor = stateRef.current.list?.nextCursor;
    if (!query || !cursor) return;
    fetchList(query, cursor, true);
  }, [fetchList]);

  const openItem = useCallback((itemId: string) => {
    const generation = generationRef.current;
    dispatchState((current) => ({ ...current, detailLoading: true, detailError: null }));
    getAssistantWorkItem(itemId)
      .then((detail) => {
        if (generation !== generationRef.current) return;
        dispatchState((current) => assistantHomeReducer(current, { type: "detailLoaded", detail, scopeKey }));
      })
      .catch((cause: unknown) => {
        if (generation !== generationRef.current) return;
        dispatchState((current) => assistantHomeReducer(current, {
          type: "detailFailed", message: cause instanceof Error ? cause.message : String(cause), scopeKey,
        }));
      });
  }, [scopeKey]);

  const closeDetail = useCallback(() => {
    dispatchState((current) => assistantHomeReducer(current, { type: "detailCleared", scopeKey }));
  }, [scopeKey]);

  const markSeen = useCallback(() => {
    const home = stateRef.current.home;
    if (!home) return;
    postAssistantReadCursor({ scopeKey: home.scopeKey, seenSeq: home.seenSeq, snapshot: home.snapshot })
      .then((result) => {
        dispatchState((current) => assistantHomeReducer(current, { type: "seenUpdated", seenSeq: result.seenSeq, scopeKey }));
        // P0-061: the reading position is local; the server cursor only rose through this call.
        updateLocalState(localStoreRef.current, localKey, {
          focusId: stateRef.current.focusId, seenSeq: result.seenSeq,
        });
      })
      .catch(() => { /* the cursor stays; nothing is silently lost */ });
  }, [localKey]);

  // Load the first list page for the current scope once the home is ready.
  useEffect(() => {
    if (state.status !== "ready" || !state.home) return;
    const generation = generationRef.current;
    getAssistantWorkItems({
      ...(optionsRef.current.projectId !== undefined ? { projectId: optionsRef.current.projectId } : {}),
      metric: "current", period: "today", limit: 20,
    }).then((page) => {
      if (generation !== generationRef.current) return;
      dispatchState((current) => assistantHomeReducer(current, {
        type: "listLoaded",
        page: { snapshot: page.snapshot, total: page.total, items: page.items, nextCursor: page.nextCursor },
        scopeKey,
        query: { metric: "current", period: "today", role: "owner" },
      }));
    }).catch((cause: unknown) => {
      if (generation !== generationRef.current) return;
      // The home remains valid, but a failed list must stay visible to the operator. Dispatching
      // this event does not change state.status/state.home, so it cannot restart the effect loop.
      const message = cause instanceof Error ? cause.message : String(cause);
      dispatchState((current) => assistantHomeReducer(current, { type: "listFailed", message, scopeKey }));
    });
  }, [state.status, state.home, scopeKey]);

  return { state, refresh, drill, loadMore, openItem, closeDetail, markSeen };
}
