import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { syncAnnotations, cleanupTemporaryCopy, buildSyncStatus } from "./offline-sync.js";

describe("offline sync degradation (P2-016)", () => {
  it("an offline sync keeps every note unsynced and never pretends an import", () => {
    const outcome = syncAnnotations({ online: false, noteIds: ["N-1", "N-2"], alreadySynced: [] });
    assert.equal(outcome.state, "offline");
    assert.equal(outcome.syncedNoteIds.length, 0, "nothing is reported as synced while offline");
    assert.deepEqual(outcome.failedNoteIds, ["N-1", "N-2"]);
  });

  it("an online sync syncs the notes", () => {
    const outcome = syncAnnotations({ online: true, noteIds: ["N-1", "N-2"], alreadySynced: [] });
    assert.equal(outcome.state, "synced");
    assert.deepEqual(outcome.syncedNoteIds, ["N-1", "N-2"]);
  });

  it("a repeated sync is idempotent: an already-synced note is not synced twice", () => {
    const first = syncAnnotations({ online: true, noteIds: ["N-1"], alreadySynced: [] });
    const second = syncAnnotations({ online: true, noteIds: ["N-1"], alreadySynced: first.syncedNoteIds });
    assert.equal(second.state, "synced");
    assert.deepEqual(second.syncedNoteIds, [], "this pass performs no second import");
    assert.deepEqual(second.skippedNoteIds, ["N-1"], "the already imported note is reported separately");
  });

  it("a failing note stays unsynced and the state is failed", () => {
    const outcome = syncAnnotations({ online: true, noteIds: ["N-1", "N-2"], alreadySynced: [], failingNoteIds: ["N-2"] });
    assert.equal(outcome.state, "failed");
    assert.deepEqual(outcome.syncedNoteIds, ["N-1"]);
    assert.deepEqual(outcome.failedNoteIds, ["N-2"]);
  });

  it("a timeout or lost response leaves the note unsynced", () => {
    const outcome = syncAnnotations({ online: true, noteIds: ["N-1"], alreadySynced: [], failingNoteIds: ["N-1"] });
    assert.equal(outcome.state, "failed");
    assert.deepEqual(outcome.failedNoteIds, ["N-1"]);
  });

  it("a proven-complete cleanup removes the directory; an unproven one reports it", () => {
    assert.deepEqual(cleanupTemporaryCopy({ tempDir: "/tmp/x", provenComplete: true }), { cleaned: true, unresolvedTempDir: null });
    assert.deepEqual(cleanupTemporaryCopy({ tempDir: "/tmp/x", provenComplete: false }), { cleaned: false, unresolvedTempDir: "/tmp/x" });
  });

  it("the sync status is explicit and the evidence page stays reachable", () => {
    const offline = buildSyncStatus({ online: false, unsyncedNoteIds: ["N-1"], lastSyncedAt: null, unresolvedTempDir: null });
    assert.equal(offline.state, "offline");
    assert.deepEqual(offline.unsyncedNoteIds, ["N-1"], "drafts are kept, not uploaded as telemetry");
    const pending = buildSyncStatus({ online: true, unsyncedNoteIds: ["N-1"], lastSyncedAt: null, unresolvedTempDir: null });
    assert.equal(pending.state, "pending_sync");
    const synced = buildSyncStatus({ online: true, unsyncedNoteIds: [], lastSyncedAt: "2026-12-19T00:00:00.000Z", unresolvedTempDir: null });
    assert.equal(synced.state, "synced");
  });

  it("an unresolved temp directory is reported, not silently widened", () => {
    const status = buildSyncStatus({ online: true, unsyncedNoteIds: [], lastSyncedAt: null, unresolvedTempDir: "/tmp/review-x" });
    assert.equal(status.unresolvedTempDir, "/tmp/review-x");
  });
});
