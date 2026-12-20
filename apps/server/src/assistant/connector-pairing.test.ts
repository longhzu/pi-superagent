import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { pairConnector, issueReviewGrant, validateReviewGrant, revokeReviewGrant, revokeConnectorPair } from "./connector-pairing.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-connector-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  return { store, itemId: reg.item.id };
}

const baseRequest = {
  projectId: "demo", itemId: "W-1", ticketId: "T-1", revision: 1, hostId: "host-1",
};

describe("connector pairing and grants (P2-013)", () => {
  it("pairs a connector and stores only the token hash", () => {
    const { store } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    assert.ok(pair.pairId.startsWith("PAIR-"));
    const row = store.db.prepare("SELECT token_hash, revoked FROM connector_pairs WHERE id=?").get(pair.pairId) as Record<string, unknown>;
    assert.equal(row.revoked, 0);
    assert.equal(String(row.token_hash).length, 64, "the token hash is stored, not the token");
  });

  it("issues a short-term single-ticket grant and validates it", () => {
    const { store, itemId } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    const grant = issueReviewGrant(store, {
      pairId: pair.pairId, projectId: "demo", itemId, ticketId: "T-1", revision: 1,
      hostId: "host-1", actions: ["read_review_description"], ttlMs: 60_000,
    });
    const validation = validateReviewGrant(store, grant.token, { ...baseRequest, itemId, action: "read_review_description" });
    assert.equal(validation.ok, true);
    assert.deepEqual(validation.actions, ["read_review_description"]);
  });

  it("an ungranted action is refused without leaking", () => {
    const { store, itemId } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    const grant = issueReviewGrant(store, {
      pairId: pair.pairId, projectId: "demo", itemId, ticketId: "T-1", revision: 1,
      hostId: "host-1", actions: ["read_review_description"], ttlMs: 60_000,
    });
    const validation = validateReviewGrant(store, grant.token, { ...baseRequest, itemId, action: "submit_draft" });
    assert.equal(validation.ok, false);
    assert.equal(validation.reason, "action_not_granted");
  });

  it("an expired grant fails", () => {
    const { store, itemId } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    const grant = issueReviewGrant(store, {
      pairId: pair.pairId, projectId: "demo", itemId, ticketId: "T-1", revision: 1,
      hostId: "host-1", actions: ["read_review_description"], ttlMs: 1,
    });
    const validation = validateReviewGrant(store, grant.token, { ...baseRequest, itemId, action: "read_review_description", now: Date.now() + 10_000 });
    assert.equal(validation.ok, false);
    assert.equal(validation.reason, "expired");
  });

  it("a revoked grant fails on replay", () => {
    const { store, itemId } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    const grant = issueReviewGrant(store, {
      pairId: pair.pairId, projectId: "demo", itemId, ticketId: "T-1", revision: 1,
      hostId: "host-1", actions: ["read_review_description"], ttlMs: 60_000,
    });
    assert.equal(revokeReviewGrant(store, grant.grantId), true);
    const replay = validateReviewGrant(store, grant.token, { ...baseRequest, itemId, action: "read_review_description" });
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, "revoked");
    // A second revoke is a no-op.
    assert.equal(revokeReviewGrant(store, grant.grantId), false);
  });

  it("a token copied to another host fails", () => {
    const { store, itemId } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    const grant = issueReviewGrant(store, {
      pairId: pair.pairId, projectId: "demo", itemId, ticketId: "T-1", revision: 1,
      hostId: "host-1", actions: ["read_review_description"], ttlMs: 60_000,
    });
    const validation = validateReviewGrant(store, grant.token, { ...baseRequest, itemId, hostId: "host-2", action: "read_review_description" });
    assert.equal(validation.ok, false);
    assert.equal(validation.reason, "host_mismatch");
  });

  it("a cross-project or cross-ticket request fails", () => {
    const { store, itemId } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    const grant = issueReviewGrant(store, {
      pairId: pair.pairId, projectId: "demo", itemId, ticketId: "T-1", revision: 1,
      hostId: "host-1", actions: ["read_review_description"], ttlMs: 60_000,
    });
    assert.equal(validateReviewGrant(store, grant.token, { ...baseRequest, itemId, projectId: "other", action: "read_review_description" }).reason, "project_mismatch");
    assert.equal(validateReviewGrant(store, grant.token, { ...baseRequest, itemId, ticketId: "T-2", action: "read_review_description" }).reason, "ticket_mismatch");
    assert.equal(validateReviewGrant(store, grant.token, { ...baseRequest, itemId, revision: 2, action: "read_review_description" }).reason, "revision_mismatch");
  });

  it("revoking the pair stops all its grants", () => {
    const { store, itemId } = fixture();
    const pair = pairConnector(store, { hostId: "host-1", label: "local" });
    const grant = issueReviewGrant(store, {
      pairId: pair.pairId, projectId: "demo", itemId, ticketId: "T-1", revision: 1,
      hostId: "host-1", actions: ["read_review_description"], ttlMs: 60_000,
    });
    assert.equal(revokeConnectorPair(store, pair.pairId), true);
    const validation = validateReviewGrant(store, grant.token, { ...baseRequest, itemId, action: "read_review_description" });
    assert.equal(validation.ok, false);
    assert.equal(validation.reason, "revoked");
  });

  it("an unknown token fails without leaking", () => {
    const { store, itemId } = fixture();
    const validation = validateReviewGrant(store, "GRANT-unknown", { ...baseRequest, itemId, action: "read_review_description" });
    assert.equal(validation.ok, false);
    assert.equal(validation.reason, "unknown_grant");
  });
});
