// P2-016: offline, disconnect and cleanup-failure degradation (03-ATOMIC-TASKS.md P2-016).
// When Pi, the connector or Arca is offline, local unsynced annotation drafts are kept and the
// user can return to the Pi evidence page. After a reconnect, only the user triggers a sync; it is
// never automatic, and a repeated sync is idempotent by noteId. A cleanup that cannot be proven
// complete reports the temporary directory instead of silently widening the delete scope.

export type SyncState = "synced" | "offline" | "pending_sync" | "failed";

export interface SyncStatus {
  state: SyncState;
  /** Note ids held locally but not yet synced; never reported as imported while offline. */
  unsyncedNoteIds: string[];
  lastSyncedAt: string | null;
  /** A temporary directory whose cleanup could not be proven complete. */
  unresolvedTempDir: string | null;
}

export interface SyncOutcome {
  state: SyncState;
  /** Notes imported by this pass only. */
  syncedNoteIds: string[];
  /** Notes proven already imported by an earlier pass; no second import is attempted. */
  skippedNoteIds: string[];
  failedNoteIds: string[];
  reason: string | null;
}

/**
 * Synchronize local annotation drafts. A sync runs only when the connection is online; an offline
 * sync keeps every note unsynced and never pretends an import happened. A repeated sync of an
 * already-synced note is idempotent (the note is not synced twice).
 */
export function syncAnnotations(input: {
  online: boolean;
  /** Note ids held locally for sync. */
  noteIds: string[];
  /** Note ids already synced in an earlier pass. */
  alreadySynced: string[];
  /** A note whose sync fails (timeout or lost response); it stays unsynced. */
  failingNoteIds?: string[];
  now?: string;
}): SyncOutcome {
  if (!input.online) {
    return { state: "offline", syncedNoteIds: [], skippedNoteIds: [], failedNoteIds: [...new Set(input.noteIds)], reason: "offline" };
  }
  const failing = new Set(input.failingNoteIds ?? []);
  const alreadySynced = new Set(input.alreadySynced);
  const synced: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const noteId of new Set(input.noteIds)) {
    if (failing.has(noteId)) { failed.push(noteId); continue; }
    // Idempotent: an already-synced note is acknowledged and never imported a second time.
    if (alreadySynced.has(noteId)) { skipped.push(noteId); continue; }
    synced.push(noteId);
  }
  const state: SyncState = failed.length > 0 ? "failed" : "synced";
  return {
    state, syncedNoteIds: synced, skippedNoteIds: skipped, failedNoteIds: failed,
    reason: failed.length > 0 ? "sync_failed" : null,
  };
}

/**
 * Clean up a temporary review directory. When the cleanup cannot be proven complete, the directory
 * is reported and the delete scope is not widened.
 */
export function cleanupTemporaryCopy(input: {
  tempDir: string;
  /** Whether the cleanup can be proven complete (the directory is gone and empty). */
  provenComplete: boolean;
}): { cleaned: boolean; unresolvedTempDir: string | null } {
  if (input.provenComplete) return { cleaned: true, unresolvedTempDir: null };
  return { cleaned: false, unresolvedTempDir: input.tempDir };
}

/** Build the user-facing sync status. Offline keeps drafts unsynced; the evidence page stays reachable. */
export function buildSyncStatus(input: {
  online: boolean;
  unsyncedNoteIds: string[];
  lastSyncedAt: string | null;
  unresolvedTempDir: string | null;
}): SyncStatus {
  return {
    state: input.online ? (input.unsyncedNoteIds.length > 0 ? "pending_sync" : "synced") : "offline",
    unsyncedNoteIds: input.unsyncedNoteIds,
    lastSyncedAt: input.lastSyncedAt,
    unresolvedTempDir: input.unresolvedTempDir,
  };
}
