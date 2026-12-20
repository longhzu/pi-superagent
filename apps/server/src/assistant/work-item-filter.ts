// P0-034: compile scope + role + metric + period + state + query text + sort + cursor bounds
// into ONE executable filter plan. Counts and lists consume the same plan, so they can never
// disagree. All values are parameterized; q never widens the owner/project security boundary.

import { computePeriodBounds, type PeriodName } from "./work-item-period.js";

export interface FilterPlanInput {
  actor: string;
  visibleProjectIds: readonly string[];
  role: "owner" | "participant" | "project";
  metric: "created" | "accepted" | "participated" | "current";
  period: PeriodName;
  from?: string | null;
  to?: string | null;
  state?: string | null;
  q?: string | null;
  /** Instant used for period computation (epoch ms or ISO); defaults to now. */
  at?: number | string;
}

export interface FilterPlan {
  /** SQL condition on the work_items alias `wi`, plus joined aliases it needs. */
  where: string;
  params: Array<string | number>;
  /** Extra FROM/JOIN clauses the plan needs (always parameterized tables). */
  joins: string;
  /** Deterministic sort: time descending, then ID descending. */
  orderBy: string;
  /** The period this plan resolves to, for snapshot binding. */
  period: { name: PeriodName; fromUtc: string; toUtc: string; fromLabel: string; toLabel: string };
}

/** Escape LIKE wildcards in user query text so q stays a literal substring filter. */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function compileFilterPlan(input: FilterPlanInput): FilterPlan {
  const bounds = computePeriodBounds({
    period: input.period,
    ...(input.at !== undefined ? { at: input.at } : {}),
    ...(input.period === "custom" && typeof input.from === "string" && typeof input.to === "string"
      ? { from: input.from, to: input.to } : {}),
  });
  // SQL binds parameters in appearance order: JOIN clauses come before WHERE, so join
  // parameters must be collected first and prepended.
  const whereClauses: string[] = [];
  const whereParams: Array<string | number> = [];
  const joinClauses: string[] = [];
  const joinParams: Array<string | number> = [];

  // Project visibility is always part of the plan; q never widens it.
  if (input.visibleProjectIds.length === 0) {
    return { where: "1=0", params: [], joins: "", orderBy: "wi.created_at DESC, wi.id DESC", period: toPlanPeriod(bounds) };
  }
  const placeholders = input.visibleProjectIds.map(() => "?").join(",");
  whereClauses.push(`wi.project_id IN (${placeholders})`);
  whereParams.push(...input.visibleProjectIds);

  // Role boundary.
  if (input.role === "owner") {
    whereClauses.push("wi.owner_actor = ?");
    whereParams.push(input.actor);
  } else if (input.role === "participant") {
    joinClauses.push("JOIN work_item_events pe ON pe.item_id = wi.id AND pe.actor = ? AND pe.kind = 'participated'");
    joinParams.push(input.actor);
  }
  // role === "project": visibility only, no owner/participant narrowing.

  // Metric time boundary. Only created/accepted/participated are period-bounded; current is a
  // point-in-time snapshot and is never filtered by creation date.
  if (input.metric === "created") {
    whereClauses.push("wi.created_at >= ? AND wi.created_at < ?");
    whereParams.push(bounds.fromUtc, bounds.toUtc);
  } else if (input.metric === "accepted") {
    // Acceptance is valid only for the latest effective attempts, with matching still-valid
    // evidence/review. A plan item additionally needs the current frozen overall-acceptance pass;
    // its acceptance date is the pass event, while a standalone item uses its latest delivery.
    const accepted = acceptedMetricClause(bounds);
    whereClauses.push(accepted.sql);
    whereParams.push(...accepted.params);
  } else if (input.metric === "participated") {
    joinClauses.push("JOIN work_item_events me ON me.item_id = wi.id AND me.actor = ? AND me.kind = 'participated' AND me.occurred_at >= ? AND me.occurred_at < ?");
    joinParams.push(input.actor, bounds.fromUtc, bounds.toUtc);
  }

  // Query text: literal substring on title, escaped; never widens scope.
  if (input.q) {
    whereClauses.push("wi.title LIKE ? ESCAPE '\\'");
    whereParams.push(`%${likeLiteral(input.q)}%`);
  }

  return {
    where: whereClauses.join(" AND "),
    params: [...joinParams, ...whereParams],
    joins: joinClauses.length ? ` ${joinClauses.join(" ")}` : "",
    orderBy: "wi.created_at DESC, wi.id DESC",
    period: toPlanPeriod(bounds),
  };
}

function acceptedMetricClause(bounds: { fromUtc: string; toUtc: string }): { sql: string; params: string[] } {
  const revision = `(SELECT MAX(wr.revision) FROM work_item_revisions wr WHERE wr.item_id=wi.id)`;
  const effective = (alias: string): string => `(
    ${alias}.item_id=wi.id AND ${alias}.revision=${revision} AND (
      ${alias}.role<>'step' OR ${alias}.step_id IS NULL OR ${alias}.attempt=(
        SELECT MAX(${alias}_m.attempt) FROM work_item_tickets ${alias}_m
        WHERE ${alias}_m.item_id=${alias}.item_id AND ${alias}_m.revision=${alias}.revision
          AND ${alias}_m.role='step' AND ${alias}_m.step_id=${alias}.step_id
      )
    )
  )`;
  const latestReport = (ticket: string, column: string, alias: string): string =>
    `(SELECT ${alias}.${column} FROM review_reports ${alias}
      WHERE ${alias}.ticket_id=${ticket} AND ${alias}.valid=1
      ORDER BY ${alias}.created_at DESC LIMIT 1)`;
  const hasStep = `EXISTS (
    SELECT 1 FROM work_item_tickets st
    WHERE st.item_id=wi.id AND st.revision=${revision}
      AND st.role='step' AND st.step_id IS NOT NULL
  )`;
  const allEffectiveValid = `(
    EXISTS (SELECT 1 FROM work_item_tickets vt WHERE ${effective("vt")})
    AND NOT EXISTS (
      SELECT 1 FROM work_item_tickets vt
      WHERE ${effective("vt")} AND NOT (
        EXISTS (SELECT 1 FROM tasks t WHERE t.id=vt.ticket_id AND t.state='DELIVERED')
        AND COALESCE((
          SELECT de.kind FROM work_item_events de
          WHERE de.item_id=wi.id AND de.kind IN ('delivered','delivery_invalidated')
            AND json_extract(de.payload_json,'$.ticketId')=vt.ticket_id
          ORDER BY de.seq DESC LIMIT 1
        ),'delivered')='delivered'
        AND EXISTS (
          SELECT 1 FROM review_reports rr
          WHERE rr.ticket_id=vt.ticket_id AND rr.valid=1
            AND rr.rowid=(
              SELECT rr2.rowid FROM review_reports rr2
              WHERE rr2.ticket_id=vt.ticket_id AND rr2.valid=1
              ORDER BY rr2.created_at DESC LIMIT 1
            )
            AND json_extract(rr.report_json,'$.overall')='PASS'
            AND EXISTS (
              SELECT 1 FROM evidence ev
              WHERE ev.ticket_id=vt.ticket_id AND ev.valid=1
                AND (ev.final_head IS NULL OR ev.final_head=rr.final_head)
                AND (ev.final_tree IS NULL OR ev.final_tree=rr.final_tree)
            )
        )
      )
    )
  )`;

  const deliveredTicketIds = `(
    SELECT evt.ticket_id FROM work_item_tickets evt WHERE ${effective("evt")}
  )`;
  const standaloneAccepted = `(
    NOT ${hasStep}
    AND EXISTS (
      SELECT 1 FROM work_item_events ae
      WHERE ae.item_id=wi.id AND ae.kind='delivered'
        AND ae.occurred_at>=? AND ae.occurred_at<?
        AND json_extract(ae.payload_json,'$.ticketId') IN ${deliveredTicketIds}
        AND ae.seq=(
          SELECT MAX(ae2.seq) FROM work_item_events ae2
          WHERE ae2.item_id=wi.id AND ae2.kind='delivered'
            AND json_extract(ae2.payload_json,'$.ticketId') IN ${deliveredTicketIds}
        )
    )
  )`;

  const liveTicketCount = `(SELECT COUNT(*) FROM work_item_tickets cnt WHERE ${effective("cnt")})`;
  const reviewSetMatches = `EXISTS (
    SELECT 1 FROM json_each(f.candidate_json) fc
    WHERE json_extract(fc.value,'$.kind')='review'
      AND json_array_length(json_extract(fc.value,'$.ticketIds'))=${liveTicketCount}
      AND NOT EXISTS (
        SELECT 1 FROM work_item_tickets mt2
        WHERE ${effective("mt2")} AND NOT EXISTS (
          SELECT 1 FROM json_each(json_extract(fc.value,'$.ticketIds')) jt
          WHERE CAST(jt.value AS TEXT)=mt2.ticket_id
        )
      )
  )`;
  const candidatesMatch = `(
    ${liveTicketCount}=(
      SELECT COUNT(*) FROM json_each(f.candidate_json) fc
      WHERE json_extract(fc.value,'$.ticketId') IS NOT NULL
        AND json_extract(fc.value,'$.kind') IN ('step','combined')
    )
    AND NOT EXISTS (
      SELECT 1 FROM work_item_tickets mt
      WHERE ${effective("mt")} AND NOT EXISTS (
        SELECT 1 FROM json_each(f.candidate_json) fc
        WHERE json_extract(fc.value,'$.ticketId')=mt.ticket_id
          AND CAST(json_extract(fc.value,'$.attempt') AS INTEGER)=mt.attempt
          AND json_extract(fc.value,'$.kind')=CASE WHEN mt.role='integration' THEN 'combined' ELSE 'step' END
          AND json_extract(fc.value,'$.finalHead') IS ${latestReport("mt.ticket_id", "final_head", "fh")}
          AND json_extract(fc.value,'$.finalTree') IS ${latestReport("mt.ticket_id", "final_tree", "ft")}
      )
    )
  )`;
  const planAccepted = `(
    ${hasStep}
    AND EXISTS (
      SELECT 1 FROM overall_acceptance_freezes f
      JOIN work_item_events oa ON oa.item_id=wi.id
      WHERE f.item_id=wi.id AND f.revision=${revision}
        AND f.rowid=(
          SELECT f2.rowid FROM overall_acceptance_freezes f2
          WHERE f2.item_id=wi.id AND f2.revision=${revision}
          ORDER BY f2.frozen_at DESC, f2.rowid DESC LIMIT 1
        )
        AND json_extract(oa.payload_json,'$.freezeId')=f.id
        AND oa.kind='overall_acceptance_passed'
        AND oa.occurred_at>=? AND oa.occurred_at<?
        AND oa.seq=(
          SELECT MAX(outcome.seq) FROM work_item_events outcome
          WHERE outcome.item_id=wi.id
            AND outcome.kind IN ('overall_acceptance_passed','overall_acceptance_failed')
            AND json_extract(outcome.payload_json,'$.freezeId')=f.id
        )
        AND ${candidatesMatch}
        AND ${reviewSetMatches}
        AND NOT EXISTS (
          SELECT 1 FROM work_item_events later
          WHERE later.item_id=wi.id AND later.seq>oa.seq
            AND later.kind IN ('delivered','delivery_invalidated')
            AND json_extract(later.payload_json,'$.ticketId') IN ${deliveredTicketIds}
        )
    )
  )`;

  return {
    sql: `(${allEffectiveValid} AND (${standaloneAccepted} OR ${planAccepted}))`,
    params: [bounds.fromUtc, bounds.toUtc, bounds.fromUtc, bounds.toUtc],
  };
}

function toPlanPeriod(bounds: ReturnType<typeof computePeriodBounds>): FilterPlan["period"] {
  return {
    name: bounds.period, fromUtc: bounds.fromUtc, toUtc: bounds.toUtc,
    fromLabel: bounds.fromLabel, toLabel: bounds.toLabel,
  };
}

/** Encode a cursor as base64url of a compact JSON binding (NOT a signature: the snapshot signs). */
export function encodeCursor(position: { lastCreatedAt: string; lastId: string }): string {
  return Buffer.from(JSON.stringify([position.lastCreatedAt, position.lastId]), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { lastCreatedAt: string; lastId: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [createdAt, id] = parsed as [unknown, unknown];
    if (typeof createdAt !== "string" || typeof id !== "string") return null;
    return { lastCreatedAt: createdAt, lastId: id };
  } catch {
    return null;
  }
}
