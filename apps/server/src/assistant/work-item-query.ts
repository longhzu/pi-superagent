// P0-036..043: the assistant-home query service. One read-only snapshot per aggregate;
// counts and lists share the compiled filter plan; every number drills into the same set.

import type { Store } from "../store/store.js";
import type {
  WorkItemHomeResponse, WorkItemListPage, WorkItemSummary, WorkItemDetailResponse,
  WorkItemStep, WorkItemActivity, WorkItemEvidenceRef, WorkItemChange, WorkItemDecision,
} from "@superagent/contracts";
import { compileFilterPlan, type FilterPlanInput } from "./work-item-filter.js";
import { createPagedCursorService, continuationClause, type PagedCursorService } from "./work-item-cursor.js";
import {
  createSnapshotService, type SnapshotPayload, type SnapshotService, type SnapshotScope,
} from "./work-item-snapshot.js";
import { projectWorkItem } from "./work-item-projector.js";
import { resolveWorkItemStatus } from "./work-item-status.js";
import { selectFocus } from "./work-item-focus.js";
import { computePeriodBounds } from "./work-item-period.js";
import type { WorkItemScope } from "./work-item-scope.js";
import { WorkItemQueryError } from "./work-item-validation.js";
import { readTicketAcceptance } from "./work-item-acceptance.js";
import { readCurrentOverallAcceptancePass } from "./overall-acceptance.js";

export class WorkItemQueryService {
  private readonly snapshots: SnapshotService;
  private readonly cursors: PagedCursorService;
  constructor(private readonly store: Store, snapshotTtlMs?: number) {
    this.snapshots = createSnapshotService(undefined, snapshotTtlMs);
    this.cursors = createPagedCursorService(this.snapshots);
  }

  /** The current business watermark: the highest unified event seq. */
  waterMark(): number {
    const row = this.store.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM work_item_events").get() as { m: number };
    return Number(row.m);
  }

  private snapshotScope(scope: WorkItemScope, input: Partial<FilterPlanInput>): SnapshotScope {
    return {
      actor: scope.actor,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      role: input.role ?? "owner",
      metric: input.metric ?? "created",
      period: input.period ?? "today",
      from: input.from ?? null,
      to: input.to ?? null,
      state: input.state ?? null,
      q: input.q ?? null,
    };
  }

  /** Count real PENDING actions attached to an item's mapped tickets in one grouped query. */
  private pendingDecisionCounts(itemIds: readonly string[]): Map<string, number> {
    const ids = [...new Set(itemIds)];
    if (ids.length === 0) return new Map();
    const rows = this.store.db.prepare(`
      SELECT wt.item_id, COUNT(*) AS c
      FROM pending_actions pa
      JOIN work_item_tickets wt ON wt.ticket_id=pa.ticket_id
      WHERE pa.state='PENDING' AND wt.item_id IN (${ids.map(() => "?").join(",")})
      GROUP BY wt.item_id`).all(...ids) as unknown as Array<{ item_id: string; c: number }>;
    return new Map(rows.map((row) => [row.item_id, Number(row.c)]));
  }

  /**
   * The current authoritative acceptance time for one item, or null when its acceptance is not
   * current. A plan item is accepted by its current overall-acceptance pass; a standalone item is
   * accepted by its latest valid delivery fact. This is the same acceptance fact set the projector
   * reads, so metric membership cannot drift from the item state.
   */
  private acceptedAt(itemId: string): string | null {
    const revision = this.store.latestWorkItemRevision(itemId);
    if (!revision) return null;
    const rows = this.store.db.prepare(
      "SELECT ticket_id, step_id, role, attempt FROM work_item_tickets WHERE item_id=? AND revision=?",
    ).all(itemId, revision.revision) as unknown as Array<{
      ticket_id: string; step_id: string | null; role: string; attempt: number;
    }>;
    if (rows.length === 0) return null;
    const stepIds = new Set(rows
      .filter((row) => row.role === "step" && row.step_id !== null)
      .map((row) => row.step_id!));
    if (stepIds.size > 0) {
      return readCurrentOverallAcceptancePass(this.store, itemId, revision.revision)?.occurredAt ?? null;
    }
    const deliveries = rows.map((row) => readTicketAcceptance(this.store, row.ticket_id));
    if (deliveries.some((fact) => fact.verdict !== "valid" || fact.deliveredAt === null)) return null;
    return deliveries
      .map((fact) => fact.deliveredAt!)
      .sort()
      .at(-1) ?? null;
  }

  private acceptedRows(plan: ReturnType<typeof compileFilterPlan>): Array<{ id: string; created_at: string }> {
    const candidates = this.store.db.prepare(
      `SELECT DISTINCT wi.id, wi.created_at FROM work_items wi${plan.joins}
       WHERE ${plan.where} ORDER BY ${plan.orderBy}`,
    ).all(...(plan.params as never[])) as unknown as Array<{ id: string; created_at: string }>;
    return candidates.filter((row) => {
      const acceptedAt = this.acceptedAt(row.id);
      return acceptedAt !== null && acceptedAt >= plan.period.fromUtc && acceptedAt < plan.period.toUtc;
    });
  }

  /** Issue or verify the snapshot for a list query; throws SNAPSHOT_STALE via the caller mapping. */
  resolveSnapshot(scope: WorkItemScope, token: string | null | undefined, input: Partial<FilterPlanInput>): { snapshot: string; seenSeq: number } {
    const snapshotScope = this.snapshotScope(scope, input);
    const waterMark = this.waterMark();
    const seenSeq = this.store.getWorkItemReadCursor(scope.actor, scope.scopeKey);
    if (token) {
      const payload = this.snapshots.verify(token, { actor: scope.actor, scope: snapshotScope });
      if (!payload || payload.kind !== "list") {
        throw new WorkItemQueryError("SNAPSHOT_STALE", "Snapshot is stale; refresh counts and the first page.");
      }
      if (this.snapshots.isStale(payload, waterMark)) {
        throw new WorkItemQueryError("SNAPSHOT_STALE", "Snapshot is stale; refresh counts and the first page.");
      }
      return { snapshot: token, seenSeq: payload.seenSeq };
    }
    return { snapshot: this.snapshots.issue({ scope: snapshotScope, waterMark, seenSeq }), seenSeq };
  }

  /** Count + paged list for one metric, sharing the compiled plan. */
  queryWorkItems(scope: WorkItemScope, query: {
    role?: "owner" | "participant" | "project";
    metric?: "created" | "accepted" | "participated" | "current";
    period?: "today" | "week" | "lastWeek" | "month" | "custom";
    from?: string | null; to?: string | null;
    state?: string | null; q?: string | null;
    snapshot?: string | null; cursor?: string | null; limit?: number;
    at?: number | string;
  }): WorkItemListPage & { snapshot: string } {
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
    const planInput: FilterPlanInput = {
      actor: scope.actor,
      visibleProjectIds: scope.visibleProjectIds,
      role: query.role ?? "owner",
      metric: query.metric ?? "created",
      period: query.period ?? "today",
      ...(query.from !== undefined ? { from: query.from } : {}),
      ...(query.to !== undefined ? { to: query.to } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.q !== undefined ? { q: query.q } : {}),
      ...(query.at !== undefined ? { at: query.at } : {}),
    };
    const { snapshot } = this.resolveSnapshot(scope, query.snapshot, planInput);
    const plan = compileFilterPlan(planInput);
    const waterMark = this.waterMark();

    // Verify the continuation cursor against the same bindings.
    let position: { lastCreatedAt: string; lastId: string } | null = null;
    if (query.cursor) {
      const verified = this.cursors.verify(query.cursor, { actor: scope.actor, scope: this.snapshotScope(scope, planInput), plan, waterMark });
      if (!verified) {
        throw new WorkItemQueryError("SNAPSHOT_STALE", "Snapshot is stale; refresh counts and the first page.");
      }
      position = verified.position;
    }

    return this.store.readSnapshot(() => {
      let rows: Array<{ id: string }>;
      let total: number;
      if (planInput.metric === "accepted") {
        // The SQL plan is the shared period/scope candidate filter; acceptance is then resolved by
        // the same authoritative facts as the projector, including freeze composition and replay.
        const accepted = this.acceptedRows(plan);
        total = accepted.length;
        const positioned = position
          ? accepted.filter((row) =>
              row.created_at < position!.lastCreatedAt
              || (row.created_at === position!.lastCreatedAt && row.id < position!.lastId))
          : accepted;
        rows = positioned.slice(0, limit).map((row) => ({ id: row.id }));
      } else {
        const countRow = this.store.db.prepare(
          `SELECT COUNT(DISTINCT wi.id) AS c FROM work_items wi${plan.joins} WHERE ${plan.where}`,
        ).get(...(plan.params as never[])) as { c: number };
        total = Number(countRow.c);

        const clauses = [plan.where];
        const params = [...plan.params];
        if (position) {
          const cont = continuationClause(position);
          clauses.push(cont.clause);
          params.push(...cont.params);
        }
        // State drill-down for the current metric: project candidate states in batch.
        let stateIds: string[] | null = null;
        if (planInput.metric === "current" && planInput.state) {
          const candidateRows = this.store.db.prepare(
            `SELECT DISTINCT wi.id FROM work_items wi${plan.joins} WHERE ${plan.where}`,
          ).all(...(params.slice(0, plan.params.length) as never[])) as unknown as Array<{ id: string }>;
          const pending = this.pendingDecisionCounts(candidateRows.map((row) => row.id));
          stateIds = candidateRows.map((row) => row.id).filter((id) => {
            const projected = projectWorkItem(this.store, id, pending.get(id) ?? 0);
            return projected?.state === planInput.state;
          });
          if (stateIds.length === 0) {
            return { snapshot, total: 0, items: [], nextCursor: null };
          }
          clauses.push(`wi.id IN (${stateIds.map(() => "?").join(",")})`);
          params.push(...stateIds);
        }
        rows = this.store.db.prepare(
          `SELECT DISTINCT wi.id FROM work_items wi${plan.joins} WHERE ${clauses.join(" AND ")} ORDER BY ${plan.orderBy} LIMIT ?`,
        ).all(...(params as never[]), limit) as unknown as Array<{ id: string }>;
      }
      const pending = this.pendingDecisionCounts(rows.map((row) => row.id));
      const items: WorkItemSummary[] = [];
      for (const row of rows) {
        const projected = projectWorkItem(this.store, row.id, pending.get(row.id) ?? 0);
        if (!projected) continue;
        items.push({
          id: projected.id, title: projected.title, projectId: projected.projectId,
          revision: projected.revision, state: projected.state, phase: projected.phase,
          done: projected.done, total: projected.total, runningCount: projected.runningCount,
          lastFact: projected.lastFact, factAt: projected.factAt,
          currentAction: projected.currentAction, nextAction: projected.nextAction, nextActor: projected.nextActor,
          blockers: projected.blockers, pendingDecisionCount: projected.pendingDecisionCount,
          evidenceRefs: projected.evidenceRefs, createdAt: projected.createdAt,
          note: projected.note,
        });
      }
      const last = rows[rows.length - 1];
      const nextCursor = rows.length === limit && last
        ? this.cursors.issue({
            scope: this.snapshotScope(scope, planInput), plan, waterMark,
            position: { lastCreatedAt: this.createdAtOf(last.id), lastId: last.id },
          })
        : null;
      return { snapshot, total, items, nextCursor };
    });
  }

  private createdAtOf(itemId: string): string {
    const row = this.store.db.prepare("SELECT created_at FROM work_items WHERE id=?").get(itemId) as { created_at: string };
    return row.created_at;
  }

  /** Counts for the home header: created/accepted/participated for the period + current states. */
  counts(scope: WorkItemScope, period: "today" | "week" | "lastWeek" | "month" | "custom", at?: number | string): {
    created: number; accepted: number; participated: number; active: number; needsYou: number; blocked: number; queued: number;
  } {
    return this.store.readSnapshot(() => {
      const countOf = (metric: "created" | "accepted" | "participated"): number => {
        const plan = compileFilterPlan({
          actor: scope.actor, visibleProjectIds: scope.visibleProjectIds,
          // Participation counts the actor's explicit actions, not ownership.
          role: metric === "participated" ? "participant" : "owner", metric, period,
          ...(at !== undefined ? { at } : {}),
        });
        if (metric === "accepted") return this.acceptedRows(plan).length;
        const row = this.store.db.prepare(
          `SELECT COUNT(DISTINCT wi.id) AS c FROM work_items wi${plan.joins} WHERE ${plan.where}`,
        ).get(...(plan.params as never[])) as { c: number };
        return Number(row.c);
      };
      const currentPlan = compileFilterPlan({
        actor: scope.actor, visibleProjectIds: scope.visibleProjectIds,
        role: "owner", metric: "current", period, ...(at !== undefined ? { at } : {}),
      });
      const rows = this.store.db.prepare(
        `SELECT DISTINCT wi.id FROM work_items wi${currentPlan.joins} WHERE ${currentPlan.where}`,
      ).all(...(currentPlan.params as never[])) as unknown as Array<{ id: string }>;
      const pending = this.pendingDecisionCounts(rows.map((row) => row.id));
      let active = 0; let needsYou = 0; let blocked = 0; let queued = 0;
      for (const row of rows) {
        const projected = projectWorkItem(this.store, row.id, pending.get(row.id) ?? 0);
        if (!projected) continue;
        if (projected.state === "ACTIVE") active += 1;
        else if (projected.state === "NEEDS_YOU") needsYou += 1;
        else if (projected.state === "BLOCKED") blocked += 1;
        else if (projected.state === "QUEUED") queued += 1;
      }
      return { created: countOf("created"), accepted: countOf("accepted"), participated: countOf("participated"), active, needsYou, blocked, queued };
    });
  }

  /**
   * Verify a signed token for the authenticated actor before resolving the scope it names.
   * The token is HMAC-authenticated by this server; callers must still resolve and authorize its
   * signed scope against current session/project state rather than trusting request fields.
   */
  readSnapshotClaims(actor: string, token: string): SnapshotPayload | null {
    return this.snapshots.verifyForActor(token, { actor });
  }

  /** P0-048: verify a read-cursor snapshot for this actor and already-resolved scope. */
  verifyReadSnapshot(scope: WorkItemScope, token: string): { seenSeq: number } | null {
    const payload = this.snapshots.verifyForActor(token, { actor: scope.actor });
    if (!payload || payload.kind !== "home" || payload.scopeKey !== scope.scopeKey
      || payload.filters.actor !== scope.actor
      || payload.filters.projectId !== scope.projectId
      || (payload.filters.sessionId !== null && payload.filters.sessionId !== scope.sessionId)
      || this.snapshots.isStale(payload, this.waterMark())) return null;
    // The business watermark at issuance is the displayed upper bound: the cursor may rise to
    // it but never past it.
    return { seenSeq: payload.waterMark };
  }

  /** P0-048: raise the actor's cursor up to the snapshot's displayed bound, never beyond. */
  applyReadCursor(scope: WorkItemScope, seenSeq: number, upperBound: number): number {
    return this.store.advanceWorkItemReadCursor(scope.actor, scope.scopeKey, seenSeq, upperBound);
  }

  /** P0-041: substantive changes after the actor's last seen position, never backfill-as-fresh. */
  changes(scope: WorkItemScope, limit = 20): WorkItemChange[] {
    return this.store.readSnapshot(() => {
      // First access: there is no stored position yet, so the baseline is the current
      // watermark and is persisted as the shown position. Older (including backfilled)
      // events are the current概况, not "just happened". Explicit "seen" only raises it.
      const row = this.store.db.prepare("SELECT last_seen_seq FROM work_item_reads WHERE actor=? AND scope_key=?")
        .get(scope.actor, scope.scopeKey) as unknown as { last_seen_seq: number } | undefined;
      let seenSeq: number;
      if (row) {
        seenSeq = Number(row.last_seen_seq);
      } else {
        seenSeq = this.waterMark();
        this.store.db.prepare(
          "INSERT OR IGNORE INTO work_item_reads(actor, scope_key, last_seen_seq) VALUES (?, ?, ?)",
        ).run(scope.actor, scope.scopeKey, seenSeq);
      }
      const visible = new Set(scope.visibleProjectIds);
      const rows = this.store.db.prepare(`
        SELECT e.seq, e.item_id, e.kind, e.occurred_at, e.payload_json, wi.title, wi.project_id
        FROM work_item_events e JOIN work_items wi ON wi.id=e.item_id
        WHERE e.seq > ? AND e.actor IS NOT NULL AND e.actor <> 'system'
        ORDER BY e.seq LIMIT ?`).all(seenSeq, limit * 4) as unknown as Array<{
          seq: number; item_id: string; kind: string; occurred_at: string; payload_json: string | null; title: string; project_id: string;
        }>;
      const out: WorkItemChange[] = [];
      for (const row of rows) {
        if (!visible.has(row.project_id)) continue;
        // Heartbeats and repeated identical ticks are not changes.
        if (row.kind === "ticket_state_changed" || row.kind === "step_status_changed") {
          // keep: these are real facts; duplicates are already idempotent by source id.
        }
        out.push({ itemId: row.item_id, title: row.title, kind: row.kind, at: row.occurred_at, summary: row.kind });
        if (out.length >= limit) break;
      }
      return out;
    });
  }

  /** P0-042: assemble the home response in one read-only snapshot. */
  getHome(scope: WorkItemScope, input: { period?: "today" | "week" | "lastWeek" | "month" | "custom"; focusId?: string | null; at?: number | string } = {}): WorkItemHomeResponse {
    return this.store.readSnapshot(() => {
      const period = input.period ?? "today";
      const counts = this.counts(scope, period, input.at);
      // Read the shown position once, before changes() persists the first-access baseline.
      const seenSeq = this.store.getWorkItemReadCursor(scope.actor, scope.scopeKey);
      const snapshot = this.snapshots.issue({
        scope: { actor: scope.actor, projectId: scope.projectId, sessionId: scope.sessionId, role: "owner", metric: "created", period, from: null, to: null, state: null, q: null },
        kind: "home",
        waterMark: this.waterMark(),
        seenSeq,
      });
      // Focus: explicit choice first, then the stable order over authorized candidates (P0-008).
      const candidateRows = this.store.db.prepare(
        `SELECT id FROM work_items WHERE project_id IN (${scope.visibleProjectIds.map(() => "?").join(",")})`,
      ).all(...scope.visibleProjectIds) as unknown as Array<{ id: string }>;
      const pending = this.pendingDecisionCounts(candidateRows.map((row) => row.id));
      const candidates = candidateRows.map((row) => {
        const item = this.store.getWorkItem(row.id)!;
        const projected = projectWorkItem(this.store, row.id, pending.get(row.id) ?? 0);
        const lastEvent = this.store.listWorkItemEvents({ itemId: row.id, limit: 1 })[0];
        return {
          id: row.id,
          projectId: item.projectId,
          explicitlySelected: input.focusId === row.id,
          lastFocusInProject: false,
          state: projected?.state ?? "QUEUED",
          authorized: true,
          lastActivityAt: lastEvent?.occurredAt ?? item.createdAt,
        };
      });
      const selection = selectFocus(candidates, input.focusId ?? null);
      const focus = selection.focusId
        ? projectWorkItem(this.store, selection.focusId, pending.get(selection.focusId) ?? 0)
        : null;
      const changes = this.changes(scope);
      const decisions = this.decisions(scope);
      return {
        asOf: new Date().toISOString(),
        timezone: "Asia/Shanghai",
        scopeKey: scope.scopeKey,
        snapshot,
        seenSeq,
        coverage: coverageOf(this.store),
        focus: focus ? {
          id: focus.id, title: focus.title, projectId: focus.projectId, revision: focus.revision,
          state: focus.state, phase: focus.phase, done: focus.done, total: focus.total,
          runningCount: focus.runningCount, lastFact: focus.lastFact, factAt: focus.factAt,
          currentAction: focus.currentAction, nextAction: focus.nextAction, nextActor: focus.nextActor,
          blockers: focus.blockers, pendingDecisionCount: focus.pendingDecisionCount,
          evidenceRefs: focus.evidenceRefs, createdAt: focus.createdAt,
          note: focus.note,
        } : null,
        counts,
        changes,
        decisions,
      };
    });
  }

  /** Real, actionable pending decisions for this actor in scope. */
  decisions(scope: WorkItemScope): WorkItemDecision[] {
    return this.store.readSnapshot(() => {
      const visible = new Set(scope.visibleProjectIds);
      const rows = this.store.db.prepare(`
        SELECT pa.id, pa.ticket_id, pa.tool_name, pa.reason, pa.created_at, wt.item_id, wi.title, wi.project_id
        FROM pending_actions pa
        JOIN work_item_tickets wt ON wt.ticket_id=pa.ticket_id
        JOIN work_items wi ON wi.id=wt.item_id
        WHERE pa.state='PENDING' AND wi.project_id IN (${scope.visibleProjectIds.map(() => "?").join(",")})
        ORDER BY pa.created_at`).all(...scope.visibleProjectIds) as unknown as Array<{
          id: string; ticket_id: string; tool_name: string; reason: string; created_at: string; item_id: string; title: string; project_id: string;
        }>;
      return rows.filter((row) => visible.has(String(row.project_id))).map((row) => ({
        decisionId: row.id, itemId: row.item_id, title: row.title,
        kind: "approval",
        at: row.created_at,
      }));
    });
  }

  /** P0-043: the detail payload for one item, scope-checked by the caller. */
  getWorkItemDetail(scope: WorkItemScope, itemId: string, afterSeq = 0, limit = 50): WorkItemDetailResponse | null {
    return this.store.readSnapshot(() => {
      const item = this.store.getWorkItem(itemId);
      if (!item || !scope.visibleProjectIds.includes(item.projectId)) return null;
      const revision = this.store.latestWorkItemRevision(itemId);
      const pending = this.pendingDecisionCounts([itemId]);
      const projected = projectWorkItem(this.store, itemId, pending.get(itemId) ?? 0);
      const events = this.store.listWorkItemEvents({ itemId, afterSeq, limit });
      const steps: WorkItemStep[] = (this.store.db.prepare(`
        SELECT wt.step_id,
               COALESCE(MAX(aps.title), wt.step_id) AS title,
               COALESCE(MAX(aps.step_key), wt.step_id) AS step_key
        FROM work_item_tickets wt
        LEFT JOIN assistant_plan_steps aps ON aps.id=wt.step_id
        WHERE wt.item_id=? AND wt.revision=? AND wt.role='step' AND wt.step_id IS NOT NULL
        GROUP BY wt.step_id ORDER BY wt.step_id`,
      ).all(itemId, revision?.revision ?? 0) as unknown as Array<{
        step_id: string; title: string; step_key: string;
      }>).map((row) => {
        const tickets = this.store.db.prepare(
          `SELECT ticket_id, attempt FROM work_item_tickets
           WHERE item_id=? AND revision=? AND role='step' AND step_id=?
           ORDER BY attempt DESC, ticket_id DESC`,
        ).all(itemId, revision?.revision ?? 0, row.step_id) as unknown as Array<{
          ticket_id: string; attempt: number;
        }>;
        const latest = tickets[0];
        let latestState: string | null = null;
        if (latest) {
          try { latestState = this.store.getTask(latest.ticket_id).state; } catch { latestState = null; }
        }
        const done = latest !== undefined
          && latestState === "DELIVERED"
          && readTicketAcceptance(this.store, latest.ticket_id).verdict === "valid";
        return {
          stepId: row.step_id, stepKey: row.step_key, title: row.title,
          done, ticketIds: tickets.map((t) => t.ticket_id), blockers: [],
        };
      });
      const activities: WorkItemActivity[] = events.map((event) => ({
        seq: event.seq, kind: event.kind, actor: event.actor, at: event.occurredAt, summary: event.kind,
      }));
      const deliveryHistory = this.store.db.prepare(`
        SELECT seq, kind, payload_json FROM work_item_events
        WHERE item_id=? AND kind IN ('delivered','delivery_invalidated')
        ORDER BY seq`).all(itemId) as unknown as Array<{
          seq: number; kind: string; payload_json: string | null;
        }>;
      const activeDelivery = new Map<string, number>();
      for (const row of deliveryHistory) {
        let ticketId: string | null = null;
        try {
          const payload = row.payload_json ? JSON.parse(String(row.payload_json)) as Record<string, unknown> : null;
          if (typeof payload?.ticketId === "string") ticketId = payload.ticketId;
        } catch {
          ticketId = null;
        }
        const key = ticketId ?? `event:${row.seq}`;
        if (row.kind === "delivered") activeDelivery.set(key, Number(row.seq));
        else if (row.kind === "delivery_invalidated") activeDelivery.delete(key);
      }
      const evidence: WorkItemEvidenceRef[] = events
        .filter((event) => event.kind === "delivered" || event.kind === "delivery_invalidated")
        .map((event) => {
          const ticketId = typeof event.payload?.ticketId === "string" ? event.payload.ticketId : null;
          const key = ticketId ?? `event:${event.seq}`;
          return {
            ref: `${itemId}/event/${event.seq}`,
            kind: "delivery" as const,
            valid: event.kind === "delivered" && activeDelivery.get(key) === event.seq,
            at: event.occurredAt,
          };
        });
      const last = events[events.length - 1];
      return {
        item: projected ? {
          id: projected.id, title: projected.title, projectId: projected.projectId, revision: projected.revision,
          state: projected.state, phase: projected.phase, done: projected.done, total: projected.total,
          runningCount: projected.runningCount, lastFact: projected.lastFact, factAt: projected.factAt,
          currentAction: projected.currentAction, nextAction: projected.nextAction, nextActor: projected.nextActor,
          blockers: projected.blockers, pendingDecisionCount: projected.pendingDecisionCount,
          evidenceRefs: projected.evidenceRefs, createdAt: projected.createdAt,
          note: projected.note,
        } : {
          id: item.id, title: item.title, projectId: item.projectId, revision: revision?.revision ?? 0,
          state: "QUEUED", phase: null, done: null, total: null, runningCount: 0,
          lastFact: null, factAt: null, currentAction: null, nextAction: null, nextActor: null,
          blockers: [], pendingDecisionCount: 0, evidenceRefs: [], createdAt: item.createdAt,
        },
        originalRequest: item.originalRequest,
        revision: revision ? {
          revision: revision.revision, goal: revision.goal, acceptance: revision.acceptance,
          createdAt: revision.createdAt, changeReason: revision.changeReason,
        } : null,
        steps,
        activities,
        evidence,
        nextCursor: events.length === limit && last ? String(last.seq) : null,
      };
    });
  }
}

function coverageOf(store: Store): string {
  const row = store.db.prepare(`
    SELECT COUNT(*) AS c FROM tasks t WHERE t.id NOT IN (SELECT ticket_id FROM work_item_tickets)`).get() as { c: number };
  return Number(row.c) === 0 ? "complete" : "partial";
}
