// P0-035: pagination cursors bound to actor, scope, filter plan, snapshot and the last item
// position. A continuation page is served only while the boundary is unchanged; otherwise the
// caller gets SNAPSHOT_STALE and must reload counts and the first page. The cursor itself is
// not a signature: the snapshot token inside it carries the binding.

import { createHash } from "node:crypto";
import type { SnapshotService, SnapshotScope } from "./work-item-snapshot.js";
import { decodeCursor, encodeCursor, type FilterPlan } from "./work-item-filter.js";

export interface CursorPosition {
  lastCreatedAt: string;
  lastId: string;
}

export interface PagedCursorService {
  /** Issue a cursor for the first page or after the given position. */
  issue(input: { scope: SnapshotScope; plan: FilterPlan; waterMark: number; position?: CursorPosition | null; seenSeq?: number }): string;
  /** Verify and decode; returns null when stale, tampered, or bound to another actor/filter. */
  verify(token: string, input: { actor: string; scope: SnapshotScope; plan: FilterPlan; waterMark: number; nowMs?: number }):
    { position: CursorPosition | null } | null;
}

function filterDigest(plan: FilterPlan): string {
  return createHash("sha256").update(JSON.stringify([
    plan.where, plan.params, plan.joins, plan.orderBy,
    plan.period.name, plan.period.fromUtc, plan.period.toUtc,
  ])).digest("hex");
}

export function createPagedCursorService(snapshotService: SnapshotService): PagedCursorService {
  return {
    issue({ scope, plan, waterMark, position, seenSeq = 0 }) {
      // The snapshot binds actor, scope, period boundaries and the business watermark; the
      // cursor adds the last item position and the filter digest.
      const snapshot = snapshotService.issue({ scope, kind: "cursor", waterMark, seenSeq });
      const payload = {
        s: snapshot,
        f: filterDigest(plan),
        p: position ? [position.lastCreatedAt, position.lastId] : null,
      };
      return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    },
    verify(token, { actor, scope, plan, waterMark, nowMs }) {
      let parsed: { s?: unknown; f?: unknown; p?: unknown };
      try {
        parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as typeof parsed;
      } catch {
        return null;
      }
      if (typeof parsed.s !== "string" || typeof parsed.f !== "string") return null;
      const payload = snapshotService.verify(parsed.s, { actor, scope, ...(nowMs !== undefined ? { nowMs } : {}) });
      if (!payload || payload.kind !== "cursor") return null;
      if (payload.filters.actor !== actor) return null;
      if (filterDigest(plan) !== parsed.f) return null;
      if (snapshotService.isStale(payload, waterMark)) return null;
      let position: CursorPosition | null = null;
      if (parsed.p !== null && parsed.p !== undefined) {
        if (!Array.isArray(parsed.p) || parsed.p.length !== 2) return null;
        const [createdAt, id] = parsed.p as [unknown, unknown];
        if (typeof createdAt !== "string" || typeof id !== "string") return null;
        position = { lastCreatedAt: createdAt, lastId: id };
      }
      return { position };
    },
  };
}

/** Keyset predicate for "time descending, ID descending" continuation, parameterized. */
export function continuationClause(position: CursorPosition): { clause: string; params: string[] } {
  return {
    clause: "(wi.created_at < ? OR (wi.created_at = ? AND wi.id < ?))",
    params: [position.lastCreatedAt, position.lastCreatedAt, position.lastId],
  };
}

export { encodeCursor, decodeCursor };
