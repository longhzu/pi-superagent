// P2-013: the paired local connector and its short-term, revocable review-description grants
// (03-ATOMIC-TASKS.md P2-013). Pi never hands the admin cookie to the connector; a grant binds
// host/ticket/revision/expiry and the action set, and expires or revokes immediately on change.
// Pi opens no arbitrary inbound shell or file RPC and uses no long-lived shared secret.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Store } from "../store/store.js";

export const REVIEW_GRANT_ACTIONS = ["read_review_description", "open_review_copy", "export_annotations", "submit_draft", "cleanup_copy"] as const;
export type ReviewGrantAction = (typeof REVIEW_GRANT_ACTIONS)[number];

export interface PairResult {
  pairId: string;
  /** The one-time pairing token; only its hash is stored. */
  token: string;
}

export interface GrantResult {
  grantId: string;
  token: string;
  expiresAt: string;
}

export interface GrantValidation {
  ok: boolean;
  reason: string | null;
  actions?: ReviewGrantAction[];
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newBearerToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Pair a local connector: it receives a revocable identity; only the token hash is stored. */
export function pairConnector(store: Store, input: { hostId: string; label: string }): PairResult {
  const pairId = `PAIR-${randomUUID().slice(0, 12).toUpperCase()}`;
  const token = randomUUID();
  store.db.prepare(
    "INSERT INTO connector_pairs(id, host_id, label, token_hash, revoked, created_at) VALUES (?, ?, ?, ?, 0, ?)",
  ).run(pairId, input.hostId, input.label, hashToken(token), new Date().toISOString());
  return { pairId, token };
}

/** Issue a short-term grant for one ticket/candidate, binding host, revision, expiry and actions. */
export function issueReviewGrant(store: Store, input: {
  pairId: string; projectId: string; itemId: string; ticketId: string; revision: number;
  hostId: string; actions: ReviewGrantAction[]; ttlMs: number;
}): GrantResult {
  if (!Number.isInteger(input.ttlMs) || input.ttlMs < 1 || input.ttlMs > 60 * 60 * 1000) {
    throw new Error("Review grant TTL must be between 1 millisecond and one hour.");
  }
  if (input.actions.length === 0 || input.actions.some((action) => !REVIEW_GRANT_ACTIONS.includes(action))) {
    throw new Error("Review grant actions must be a non-empty allowlisted set.");
  }
  const pair = store.db.prepare(
    "SELECT id, host_id, revoked FROM connector_pairs WHERE id=?",
  ).get(input.pairId) as { id: string; host_id: string; revoked: number } | undefined;
  if (!pair || Number(pair.revoked) === 1) throw new Error("Connector pair is missing or revoked.");
  if (pair.host_id !== input.hostId) throw new Error("Review grant host must match the paired connector.");
  const grantId = `GRANT-${randomUUID().slice(0, 12).toUpperCase()}`;
  const token = newBearerToken();
  const expiresAt = new Date(Date.now() + input.ttlMs).toISOString();
  store.db.prepare(
    `INSERT INTO review_grants(id, pair_id, project_id, item_id, ticket_id, revision, host_id, actions_json, expires_at, revoked, created_at, token_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(grantId, input.pairId, input.projectId, input.itemId, input.ticketId, input.revision, input.hostId,
    JSON.stringify([...new Set(input.actions)]), expiresAt, new Date().toISOString(), hashToken(token));
  return { grantId, token, expiresAt };
}

/**
 * Validate a grant token for a request. The token is the issued grant id in this single-ticket
 * scope. The grant is valid only while it is unrevoked, unexpired, on the same host and project,
 * and the requested action is in the granted set. A copied token, a cross-project/ticket request,
 * a replay after revocation or expiry all fail without leaking.
 */
export function validateReviewGrant(store: Store, token: string, request: {
  projectId: string; itemId: string; ticketId: string; revision: number; hostId: string; action: ReviewGrantAction;
  now?: number;
}): GrantValidation {
  if (!token) return { ok: false, reason: "unknown_grant" };
  const row = store.db.prepare(
    `SELECT g.*, p.revoked AS pair_revoked, p.host_id AS pair_host_id
     FROM review_grants g JOIN connector_pairs p ON p.id=g.pair_id
     WHERE g.token_hash=?`,
  ).get(hashToken(token)) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, reason: "unknown_grant" };
  return validateRow(store, row, request);
}

function validateRow(store: Store, row: Record<string, unknown>, request: {
  projectId: string; itemId: string; ticketId: string; revision: number; hostId: string; action: ReviewGrantAction;
  now?: number;
}): GrantValidation {
  const now = request.now ?? Date.now();
  if (Number(row.revoked) === 1) return { ok: false, reason: "revoked" };
  if (Number(row.pair_revoked) === 1) return { ok: false, reason: "revoked" };
  if (String(row.expires_at) <= new Date(now).toISOString()) return { ok: false, reason: "expired" };
  if (String(row.host_id) !== request.hostId) return { ok: false, reason: "host_mismatch" };
  if (String(row.pair_host_id) !== request.hostId) return { ok: false, reason: "host_mismatch" };
  if (String(row.project_id) !== request.projectId) return { ok: false, reason: "project_mismatch" };
  if (String(row.item_id) !== request.itemId) return { ok: false, reason: "item_mismatch" };
  if (String(row.ticket_id) !== request.ticketId) return { ok: false, reason: "ticket_mismatch" };
  if (Number(row.revision) !== request.revision) return { ok: false, reason: "revision_mismatch" };
  const actions = JSON.parse(String(row.actions_json)) as ReviewGrantAction[];
  if (!actions.includes(request.action)) return { ok: false, reason: "action_not_granted" };
  return { ok: true, reason: null, actions };
}

/** Revoke a grant immediately; a later replay fails. */
export function revokeReviewGrant(store: Store, grantId: string): boolean {
  const result = store.db.prepare("UPDATE review_grants SET revoked=1 WHERE id=? AND revoked=0").run(grantId);
  return Number(result.changes) > 0;
}

/** Revoke a connector pair; all its grants stop validating. */
export function revokeConnectorPair(store: Store, pairId: string): boolean {
  const result = store.db.prepare("UPDATE connector_pairs SET revoked=1 WHERE id=? AND revoked=0").run(pairId);
  if (Number(result.changes) > 0) {
    store.db.prepare("UPDATE review_grants SET revoked=1 WHERE pair_id=? AND revoked=0").run(pairId);
  }
  return Number(result.changes) > 0;
}
