// P0-061: per-actor, per-project, per-session local persistence of focus, unsent draft and
// reading position. Storage keys never contain secrets; a broken or unavailable store degrades
// to memory and tells the user this session will not restore. Drafts never enter the API, logs
// or telemetry, and reading a position locally never raises the server cursor.

export interface AssistantLocalState {
  focusId: string | null;
  draft: string;
  seenSeq: number;
}

export interface LocalStateStore {
  load(key: string): AssistantLocalState | null;
  save(key: string, state: AssistantLocalState): void;
  clear(key: string): void;
}

const PREFIX = "pi-assistant-home:";

/** Build a storage key without secrets: actor + project + session only. */
export function localStateKey(input: { actor: string; projectId?: string | null; sessionId?: string | null }): string {
  const parts = [PREFIX, input.actor || "anonymous"];
  if (input.projectId) parts.push(`project:${input.projectId}`);
  if (input.sessionId) parts.push(`session:${input.sessionId}`);
  return parts.join("|");
}

/** Wrap window.localStorage, degrading to an in-memory map when storage is unavailable. */
export function createLocalStateStore(storage?: Storage | null): LocalStateStore & { degraded: boolean } {
  const memory = new Map<string, string>();
  const usable = (() => {
    if (!storage) return false;
    try {
      const probe = `${PREFIX}__probe__`;
      storage.setItem(probe, "1");
      storage.removeItem(probe);
      return true;
    } catch {
      return false;
    }
  })();
  return {
    degraded: !usable,
    load(key: string): AssistantLocalState | null {
      const raw = usable ? storage!.getItem(key) : memory.get(key) ?? null;
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as Partial<AssistantLocalState>;
        return {
          focusId: typeof parsed.focusId === "string" ? parsed.focusId : null,
          draft: typeof parsed.draft === "string" ? parsed.draft : "",
          seenSeq: typeof parsed.seenSeq === "number" && Number.isFinite(parsed.seenSeq) ? parsed.seenSeq : 0,
        };
      } catch {
        // Corrupted storage degrades to empty, never throws into the page.
        return null;
      }
    },
    save(key: string, state: AssistantLocalState): void {
      const raw = JSON.stringify({ focusId: state.focusId, draft: state.draft, seenSeq: state.seenSeq });
      if (usable) {
        try { storage!.setItem(key, raw); } catch { memory.set(key, raw); }
      } else {
        memory.set(key, raw);
      }
    },
    clear(key: string): void {
      memory.delete(key);
      if (usable) {
        try { storage!.removeItem(key); } catch { /* nothing else to clear */ }
      }
    },
  };
}

/** Restore on load; a corrupted or missing entry yields the initial state. */
export function restoreLocalState(store: LocalStateStore, key: string): AssistantLocalState {
  return store.load(key) ?? { focusId: null, draft: "", seenSeq: 0 };
}

/** Persist; failures are silent to the caller because the store already degraded safely. */
export function persistLocalState(store: LocalStateStore, key: string, state: AssistantLocalState): void {
  store.save(key, state);
}

/**
 * Update only the named fields. The assistant chat and home share one key per scope; a partial
 * update must not erase the draft, focus or reading position owned by the other surface.
 */
export function updateLocalState(
  store: LocalStateStore,
  key: string,
  patch: Partial<AssistantLocalState>,
): AssistantLocalState {
  const current = restoreLocalState(store, key);
  const next: AssistantLocalState = {
    focusId: patch.focusId !== undefined ? patch.focusId : current.focusId,
    draft: patch.draft !== undefined ? patch.draft : current.draft,
    seenSeq: patch.seenSeq !== undefined ? patch.seenSeq : current.seenSeq,
  };
  store.save(key, next);
  return next;
}

/**
 * Clear a sent draft only when storage still holds that exact text. If the operator typed a newer
 * draft while the request was in flight, that newer text stays untouched.
 */
export function clearDraftIfUnchanged(store: LocalStateStore, key: string, sent: string): boolean {
  const current = store.load(key);
  if (!current || current.draft !== sent) return false;
  store.save(key, { ...current, draft: "" });
  return true;
}
