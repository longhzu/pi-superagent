// P0-009: tamper-evident snapshot tokens for work-item list pagination and read cursors.
// The token binds actor, scope, filters/period boundaries, business watermark, display sequence
// and an expiry. HMAC-signed with a server-held secret; the client never chooses the key and
// the token never appears in error responses.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface SnapshotScope {
  actor: string;
  projectId: string | null;
  sessionId: string | null;
  role: string;
  metric: string;
  period: string;
  from: string | null;
  to: string | null;
  state: string | null;
  q: string | null;
}

export type SnapshotKind = "home" | "list" | "cursor";

export interface SnapshotPayload {
  actor: string;
  scopeKey: string;
  kind: SnapshotKind;
  /** Business watermark (monotonic event seq) the snapshot was computed at. */
  waterMark: number;
  /** Display sequence: how many items the client has already been shown in this scope. */
  seenSeq: number;
  issuedAt: number;
  expiresAt: number;
  filters: SnapshotScope;
}

export interface SnapshotService {
  issue(input: { scope: SnapshotScope; kind?: SnapshotKind; waterMark: number; seenSeq?: number; ttlMs?: number }): string;
  /**
   * Verify token integrity, actor binding and expiry without trusting a caller-supplied filter
   * shape. Callers must still authorize the signed scope against current server state.
   */
  verifyForActor(token: string, input: { actor: string; nowMs?: number }): SnapshotPayload | null;
  /** Returns the payload, or null when the token is tampered, expired or belongs elsewhere. */
  verify(token: string, input: { actor: string; scope: SnapshotScope; nowMs?: number }): SnapshotPayload | null;
  /** True when the current business watermark can no longer reproduce this snapshot. */
  isStale(payload: SnapshotPayload, waterMark: number): boolean;
}

export function createSnapshotService(secret?: string, ttlMs = 15 * 60 * 1000): SnapshotService {
  const key = secret && secret.length > 0 ? secret : randomBytes(32).toString("hex");
  const sign = (body: string): string => createHmac("sha256", key).update(body).digest("base64url");

  const encodeFilters = (filters: SnapshotScope): string => JSON.stringify([
    filters.actor, filters.projectId, filters.sessionId, filters.role, filters.metric,
    filters.period, filters.from, filters.to, filters.state, filters.q,
  ]);
  const verifyForActor: SnapshotService["verifyForActor"] = (token, { actor, nowMs }) => {
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [body, signature] = parts as [string, string];
    const expected = sign(body);
    const a = Buffer.from(signature, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    let payload: SnapshotPayload;
    try {
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SnapshotPayload;
    } catch {
      return null;
    }
    const now = nowMs ?? Date.now();
    if (!payload || payload.actor !== actor) return null;
    if (typeof payload.expiresAt !== "number" || typeof payload.issuedAt !== "number"
      || now > payload.expiresAt) return null;
    if (typeof payload.waterMark !== "number" || typeof payload.seenSeq !== "number"
      || typeof payload.scopeKey !== "string" || !payload.filters
      || typeof payload.filters !== "object"
      || payload.filters.actor !== actor
      || !["home", "list", "cursor"].includes(payload.kind)) return null;
    return payload;
  };

  return {
    issue({ scope, kind = "list", waterMark, seenSeq = 0, ttlMs: ttl }) {
      const now = Date.now();
      const payload: SnapshotPayload = {
        actor: scope.actor,
        scopeKey: scope.projectId ? `project:${scope.projectId}` : "global",
        kind,
        waterMark,
        seenSeq,
        issuedAt: now,
        expiresAt: now + (ttl ?? ttlMs),
        filters: scope,
      };
      const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      return `${body}.${sign(body)}`;
    },
    verifyForActor,
    verify(token, { actor, scope, nowMs }) {
      const payload = verifyForActor(token, { actor, ...(nowMs !== undefined ? { nowMs } : {}) });
      if (!payload) return null;
      // The same token presented under different filters/scope is stale, not silently reused.
      if (encodeFilters(payload.filters) !== encodeFilters(scope)) return null;
      return payload;
    },
    isStale(payload, waterMark) {
      return waterMark > payload.waterMark;
    },
  };
}

/** Stable reason for a 409: the snapshot cannot reproduce the current result set. */
export const SNAPSHOT_STALE_MESSAGE = "Snapshot is stale; refresh counts and the first page.";
