import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-review-session-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  return { store, itemId: reg.item.id };
}

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const TREE = "c".repeat(40);
const BASE = "d".repeat(40);
const FINGERPRINT_A = "e".repeat(64);
const FINGERPRINT_B = "f".repeat(64);

describe("review sessions (P2-003)", () => {
  it("replaying the same candidate returns the same session", () => {
    const { store, itemId } = fixture();
    const first = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE, finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed",
    });
    const second = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE, finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed",
    });
    assert.equal(second.duplicate, true);
    assert.equal(second.session.id, first.session.id, "the same candidate reuses the session");
    assert.equal(store.listReviewSessions(itemId).length, 1);
  });

  it("a new finalHead creates a new version and marks the old session stale", () => {
    const { store, itemId } = fixture();
    const first = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE, finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed",
    });
    const second = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE, finalHead: HEAD_B, finalTree: TREE, candidateKind: "committed",
    });
    assert.equal(second.duplicate, false);
    assert.notEqual(second.session.id, first.session.id);
    assert.equal(second.session.descriptionVersion, 2);
    assert.equal(second.session.status, "current");
    // The old session is identifiable as stale.
    assert.equal(store.getReviewSession(first.session.id)!.status, "stale");
  });

  it("does not store an admin cookie or key, and the host path is not the primary key", () => {
    const { store, itemId } = fixture();
    const session = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "C:\\Users\\private\\host", workspaceId: "ws-1", baseCommit: BASE, finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed",
    });
    const row = store.db.prepare("SELECT * FROM review_sessions WHERE id=?").get(session.session.id) as Record<string, unknown>;
    const values = Object.values(row).map((v) => String(v)).join(" ");
    assert.ok(!/cookie|secret|password|api[_-]?key/i.test(values), "no admin cookie or key stored");
    // The id is a generated RVS- id, not the host path.
    assert.match(session.session.id, /^RVS-/);
  });

  it("cross-project and cross-actor listings are filtered", () => {
    const { store, itemId } = fixture();
    store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE, finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed",
    });
    assert.equal(store.listReviewSessions(itemId, "someone-else").length, 0);
    assert.equal(store.listReviewSessions(itemId, "Administrator", "other").length, 0);
    assert.equal(store.listReviewSessions(itemId, "Administrator", "demo").length, 1);
  });

  it("persists the complete uncommitted workspace binding and keeps HEAD for display", () => {
    const { store, itemId } = fixture();
    const first = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
      finalHead: HEAD_A, finalTree: null, candidateKind: "uncommitted",
      baseTree: TREE, workspaceFingerprint: FINGERPRINT_A,
      files: ["src/z.txt", "src/a.txt"],
    });
    assert.equal(first.session.finalHead, HEAD_A);
    assert.equal(first.session.candidateKey, FINGERPRINT_A);
    assert.equal(first.session.baseTree, TREE);
    assert.equal(first.session.workspaceFingerprint, FINGERPRINT_A);
    assert.deepEqual(first.session.files, ["src/a.txt", "src/z.txt"]);
    const row = store.db.prepare(
      "SELECT final_head, head_commit, base_tree, workspace_fingerprint, files_json FROM review_sessions WHERE id=?",
    ).get(first.session.id) as Record<string, unknown>;
    assert.deepEqual({ ...row }, {
      final_head: FINGERPRINT_A,
      head_commit: HEAD_A,
      base_tree: TREE,
      workspace_fingerprint: FINGERPRINT_A,
      files_json: JSON.stringify(["src/a.txt", "src/z.txt"]),
    });

    const replay = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
      finalHead: HEAD_A, finalTree: null, candidateKind: "uncommitted",
      baseTree: TREE, workspaceFingerprint: FINGERPRINT_A,
      files: ["src/a.txt", "src/z.txt"],
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.session.id, first.session.id);
    assert.equal(store.listReviewSessions(itemId).length, 1);
  });

  it("changes the workspace fingerprint when the dirty candidate changes and safely reopens an exact prior candidate", () => {
    const { store, itemId } = fixture();
    const first = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
      finalHead: HEAD_A, finalTree: null, candidateKind: "uncommitted",
      baseTree: TREE, workspaceFingerprint: FINGERPRINT_A, files: ["src/a.txt"],
    });
    const second = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
      finalHead: HEAD_A, finalTree: null, candidateKind: "uncommitted",
      baseTree: TREE, workspaceFingerprint: FINGERPRINT_B, files: ["src/a.txt"],
    });
    assert.notEqual(second.session.id, first.session.id);
    assert.equal(second.session.descriptionVersion, 2);
    assert.equal(store.getReviewSession(first.session.id)!.status, "stale");

    const reverted = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
      finalHead: HEAD_A, finalTree: null, candidateKind: "uncommitted",
      baseTree: TREE, workspaceFingerprint: FINGERPRINT_A, files: ["src/a.txt"],
    });
    assert.equal(reverted.duplicate, true);
    assert.equal(reverted.session.id, first.session.id);
    assert.equal(reverted.session.status, "current");
    assert.equal(store.getReviewSession(second.session.id)!.status, "stale");
    assert.equal(store.listReviewSessions(itemId).filter((session) => session.status === "current").length, 1);
  });

  it("rejects incomplete or mixed committed/uncommitted identity bindings", () => {
    const { store, itemId } = fixture();
    const base = {
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
    } as const;
    assert.throws(() => store.registerReviewSession({
      ...base, finalHead: HEAD_A, finalTree: null, candidateKind: "uncommitted",
      workspaceFingerprint: FINGERPRINT_A,
    }), /base tree/i);
    assert.throws(() => store.registerReviewSession({
      ...base, finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed",
      baseTree: TREE,
    }), /uncommitted-only/i);
    assert.throws(() => store.registerReviewSession({
      ...base, finalHead: HEAD_A, finalTree: null, candidateKind: "uncommitted",
      baseTree: TREE, workspaceFingerprint: FINGERPRINT_A, files: ["../secret.txt"],
    }), /file list is invalid/i);
  });

  it("backfills the file list when a pre-v38 committed session is replayed", () => {
    const { store, itemId } = fixture();
    const first = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
      finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed", files: ["src/a.txt"],
    });
    store.db.prepare("UPDATE review_sessions SET files_json=NULL WHERE id=?").run(first.session.id);

    const replay = store.registerReviewSession({
      itemId, ticketId: "T-1", projectId: "demo", actor: "Administrator",
      hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE,
      finalHead: HEAD_A, finalTree: TREE, candidateKind: "committed", files: ["src/b.txt"],
    });
    assert.equal(replay.duplicate, true);
    assert.deepEqual(replay.session.files, ["src/b.txt"]);
  });
});
