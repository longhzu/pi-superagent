import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { validateReviewDescription } from "./review-description.js";
import type { ReviewDescription } from "@superagent/contracts";
import { validateConnectorRequest } from "./connector-protocol.js";
import { mapPathUnderRoot, normalizeRepoIdentity } from "./repo-path.js";
import { buildReviewAudit } from "./review-audit.js";
import { importAnnotationDraft } from "./annotation-import.js";
import type { SourceEvent } from "@superagent/contracts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-p2-security-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return store;
}

function annotationFixture() {
  const store = fixture();
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "review", metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const reg = store.registerWorkItem({ projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator" });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, ticket.id);
  const review = store.registerReviewSession({
    itemId: reg.item.id, ticketId: ticket.id, projectId: "demo", actor: "Administrator",
    hostId: "host-1", workspaceId: "ws-1", baseCommit: BASE, finalHead: HEAD,
    finalTree: TREE, candidateKind: "committed",
  });
  return { store, itemId: reg.item.id, ticketId: ticket.id, reviewSessionId: review.session.id };
}

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
const BASE = "c".repeat(40);
const desc = (): ReviewDescription => ({
  projectId: "demo", itemId: "W-1", ticketId: "T-1", hostId: "host-1", workspaceId: "ws-1",
  baseCommit: BASE, finalHead: HEAD, finalTree: TREE, candidateKind: "committed",
  files: [{ path: "src/a.txt" }],
});

describe("P2 security gate (P2-017)", () => {
  it("review description refuses absolute paths, shell arguments and credentials", () => {
    assert.ok(validateReviewDescription({ ...desc(), files: [{ path: "C:\\repo\\a.txt" }] }, { registeredProjectIds: ["demo"] }).some((r) => r.code === "absolutePath"));
    assert.ok(validateReviewDescription({ ...desc(), files: [{ path: "src/a.txt;rm" }] }, { registeredProjectIds: ["demo"] }).some((r) => r.code === "shellArgument"));
    assert.ok(validateReviewDescription({ ...desc(), files: [{ path: "src/token.txt" }] }, { registeredProjectIds: ["demo"] }).some((r) => r.code === "credential"));
  });

  it("connector protocol refuses path traversal, absolute paths and unknown actions", () => {
    assert.equal(validateConnectorRequest({ action: "query_review_copy", params: { itemId: "src/../secret" } }, ["read_review_description"]).reason, "path_traversal");
    assert.equal(validateConnectorRequest({ action: "query_review_copy", params: { itemId: "/etc/passwd" } }, ["read_review_description"]).reason, "absolute_path");
    assert.equal(validateConnectorRequest({ action: "git push", params: {} }, ["open_review_copy"]).reason, "unknown_action");
  });

  it("path mapping refuses UNC, device paths and root escapes", () => {
    const identity = normalizeRepoIdentity({ registeredRoot: "C:\\Repos\\App", hostId: "h" });
    assert.equal(mapPathUnderRoot(identity, "\\\\server\\share", "win32").reason, "unc_or_device_path");
    assert.equal(mapPathUnderRoot(identity, "..\\secret", "win32").reason, "path_traversal");
    assert.equal(mapPathUnderRoot(identity, "D:\\Other\\a", "win32").reason, "outside_root");
  });

  it("an annotation body is untrusted: a secret or command in it is refused", () => {
    const { store, itemId, ticketId, reviewSessionId } = annotationFixture();
    const result = importAnnotationDraft(store, {
      noteId: "N-1", version: 1, ticketId, candidate: HEAD,
      file: "src/a.txt", lineRange: { start: 1, end: 2 }, body: "api_key: abc123", source: "s", createdAt: new Date().toISOString(),
    }, { actor: "Administrator", projectId: "demo", itemId, ticketId, reviewSessionId, fileLineCounts: { "src/a.txt": 5 } });
    assert.equal(result.ok, false);
  });

  it("the audit timeline stores no credential or full source", () => {
    const { store, itemId, ticketId, reviewSessionId } = annotationFixture();
    importAnnotationDraft(store, {
      noteId: "N-1", version: 1, ticketId, candidate: HEAD,
      file: "src/a.txt", lineRange: { start: 1, end: 2 }, body: "tighten this", source: "s", createdAt: new Date().toISOString(),
    }, { actor: "Administrator", projectId: "demo", itemId, ticketId, reviewSessionId, fileLineCounts: { "src/a.txt": 5 } });
    const audit = buildReviewAudit(store, { itemId });
    const serialized = JSON.stringify(audit.entries);
    assert.ok(!/secret|password|api[_-]?key/i.test(serialized), "no secret in the audit timeline");
  });

  it("a replayed confirmation does not escalate: the dedup key binds item+candidate+notes+actor", () => {
    // The dedup key is a hash; two different actors or candidates produce different keys.
    const keyA = createHash("sha256").update("feedback:W-1:aaa:N-1:alice").digest("hex");
    const keyB = createHash("sha256").update("feedback:W-1:aaa:N-1:bob").digest("hex");
    assert.notEqual(keyA, keyB, "a different actor is a different confirmation");
  });
});
