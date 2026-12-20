// P1-012..016: overall-acceptance candidate contract, immutable candidate freeze and evaluation.
// A Ticket DELIVERED is never enough. Every candidate binds an exact ticket/attempt or an exact
// ticket set, and evaluation reads only the current authoritative delivery, evidence and review
// facts. No model self-report and no command re-run are used here.

import type {
  OverallAcceptanceCandidate,
  OverallAcceptanceResult,
  OverallAcceptanceSpec,
} from "@superagent/contracts";
import { createHash } from "node:crypto";
import type { Store } from "../store/store.js";
import { readTicketAcceptance } from "./work-item-acceptance.js";

export interface OverallAcceptanceExecution {
  itemId: string;
  revision: number;
  passed: boolean;
  reasons: string[];
  missingRequired: string[];
  /** True when the frozen candidate set could not be enumerated. */
  incomplete: boolean;
  /** Immutable freeze used by this execution, when a complete set exists. */
  freezeId: string | null;
}

interface TicketBindingRow {
  ticket_id: string;
  step_id: string | null;
  role: string;
  attempt: number;
}

interface DeliveryFactRow {
  kind: string;
  payload_json: string | null;
}

/**
 * Execute an explicit overall-acceptance attempt. Each changed ticket/attempt composition receives
 * a new immutable freeze; replay of the same composition reuses the existing freeze and event.
 */
export function executeOverallAcceptance(store: Store, itemId: string, revision?: number): OverallAcceptanceExecution {
  const revisions = store.listWorkItemRevisions(itemId);
  const target = revision !== undefined ? revisions.find((row) => row.revision === revision) : revisions.at(-1);
  const rev = target?.revision ?? revision ?? 0;
  // Always enumerate the live composition first. Frozen history is never allowed to silently hide
  // a ticket that was added after an earlier attempt.
  const live = buildOverallAcceptanceSpec(store, itemId, rev);
  let spec = live;
  let freezeId: string | null = null;
  if (live.complete) {
    const frozen = store.freezeOverallAcceptance({
      itemId, revision: rev, candidateJson: JSON.stringify(live.candidates),
    });
    freezeId = frozen.id;
    spec = {
      itemId, revision: rev,
      candidates: JSON.parse(frozen.candidateJson) as OverallAcceptanceCandidate[],
      complete: true,
    };
  }
  const result = evaluateOverallAcceptance(store, spec);
  const stateHash = evaluationStateHash(store, spec, result);
  const resultKind = result.passed ? "overall_acceptance_passed" : "overall_acceptance_failed";
  const prior = freezeId
    ? readOverallAcceptanceOutcomes(store, itemId, freezeId).at(-1) ?? null
    : null;
  // Replaying the same facts and conclusion reuses the same source id. After a real transition
  // (pass → fail → pass) the final state is byte-identical to the first pass, so bind the new
  // conclusion to the previous outcome sequence and keep the full history.
  const sameConclusion = prior !== null
    && prior.kind === resultKind
    && prior.payload?.stateHash === stateHash;
  const transition = sameConclusion
    ? Number(prior.payload?.transition ?? 0)
    : prior?.seq ?? 0;
  const sourceId = freezeId
    ? `overall:${itemId}:${rev}:${freezeId}:${stateHash}:${transition}`
    : `overall:${itemId}:${rev}:incomplete:${stateHash}:${transition}`;
  // A frozen version may produce a pass and later a fail; kind participates in the unique key,
  // while a replay of the same conclusion adds nothing.
  store.appendWorkItemEvent({
    itemId, revision: rev,
    kind: resultKind,
    actor: "system", sourceKind: "overall_acceptance", sourceId,
    payload: {
      passed: result.passed, reasons: result.reasons, missingRequired: result.missingRequired,
      freezeId, stateHash, transition,
    },
  });
  return {
    itemId, revision: rev, passed: result.passed, reasons: result.reasons,
    missingRequired: result.missingRequired, incomplete: !spec.complete, freezeId,
  };
}

/** Build the complete candidate set for one revision, or a non-complete spec when it cannot be
 * enumerated (no revision, no tickets, or steps without a resolvable ticket). */
export function buildOverallAcceptanceSpec(store: Store, itemId: string, revision?: number): OverallAcceptanceSpec {
  const revisions = store.listWorkItemRevisions(itemId);
  const target = revision !== undefined
    ? revisions.find((row) => row.revision === revision)
    : revisions.at(-1);
  if (!target) return { itemId, revision: revision ?? 0, candidates: [], complete: false };

  const rows = effectiveTicketRows(store, itemId, target.revision);
  const candidates: OverallAcceptanceCandidate[] = [];
  for (const row of rows) {
    const fact = readTicketAcceptance(store, row.ticket_id);
    const passCondition = `工单 ${row.ticket_id}（attempt ${row.attempt}）的交付、检查与复核证据均有效`;
    candidates.push({
      kind: row.role === "integration" ? "combined" : "step",
      id: row.step_id
        ? `${row.role === "integration" ? "combined" : "step"}:${row.step_id}`
        : `ticket:${row.ticket_id}`,
      ticketId: row.ticket_id,
      attempt: row.attempt,
      // Capture a known delivery identity even after it was invalidated. Invalidation affects the
      // verdict, not which candidate was under acceptance, so retrying acceptance does not mint a
      // different freeze for the same attempt. A never-delivered attempt remains null.
      finalHead: fact.finalHead,
      finalTree: fact.finalTree,
      required: true,
      passCondition,
    });
  }

  const ticketIds = rows.map((row) => row.ticket_id);
  candidates.push({
    kind: "review",
    id: `review:${target.revision}`,
    ticketIds,
    required: true,
    passCondition: "冻结工单集合均存在绑定当前候选版本的通过复核",
  });
  candidates.push({
    kind: "evidence",
    id: `evidence:${target.revision}`,
    ticketIds,
    required: true,
    passCondition: "冻结工单集合均存在未撤回且绑定当前候选版本的证据",
  });

  const complete = rows.length > 0 && rows.every((row) => {
    try { return store.getTask(row.ticket_id) !== undefined; } catch { return false; }
  });
  return { itemId, revision: target.revision, candidates, complete };
}

/** Evaluate a frozen spec against current authoritative facts. */
export function evaluateOverallAcceptance(store: Store, spec: OverallAcceptanceSpec): OverallAcceptanceResult {
  if (!spec.complete) {
    return { passed: false, reasons: ["必要产物集合无法列全，不生成可执行验收"], missingRequired: [] };
  }
  const reasons: string[] = [];
  const missingRequired: string[] = [];
  for (const candidate of spec.candidates) {
    if (!candidatePasses(store, spec, candidate)) {
      reasons.push(`${candidate.id}：${candidate.passCondition}（未通过）`);
      if (candidate.required) missingRequired.push(candidate.id);
    }
  }
  return { passed: missingRequired.length === 0 && reasons.length === 0, reasons, missingRequired };
}

export interface CurrentOverallAcceptancePass {
  freezeId: string;
  eventSeq: number;
  occurredAt: string;
}

/**
 * Return the current measured pass for the latest frozen set. Stale or invalidated facts and a
 * hand-written event without its matching freeze are rejected.
 */
export function readCurrentOverallAcceptancePass(
  store: Store,
  itemId: string,
  revision: number,
): CurrentOverallAcceptancePass | null {
  const frozen = store.getOverallAcceptanceFreeze(itemId, revision);
  if (!frozen) return null;
  const live = buildOverallAcceptanceSpec(store, itemId, revision);
  if (!live.complete) return null;
  let candidates: OverallAcceptanceCandidate[];
  try {
    candidates = JSON.parse(frozen.candidateJson) as OverallAcceptanceCandidate[];
  } catch {
    return null;
  }
  // A freeze never hides a ticket or attempt added later. Until the user explicitly runs overall
  // acceptance for the new live composition, the old pass cannot make the item ACCEPTED.
  if (JSON.stringify(live.candidates) !== JSON.stringify(candidates)) return null;

  const outcomes = readOverallAcceptanceOutcomes(store, itemId, frozen.id);
  const latest = outcomes[outcomes.length - 1];
  if (!latest || latest.kind !== "overall_acceptance_passed") return null;

  // A later withdrawal or replacement delivery invalidates the old pass even if the ticket later
  // becomes valid again. The user must run acceptance again to create a newer conclusion.
  const ticketIds = new Set(candidates.flatMap((candidate) => {
    if (candidate.ticketId) return [candidate.ticketId];
    return candidate.ticketIds ?? [];
  }));
  const latestDeliverySeq = (store.db.prepare(
    `SELECT seq, payload_json FROM work_item_events
     WHERE item_id=? AND kind IN ('delivered','delivery_invalidated') ORDER BY seq`,
  ).all(itemId) as unknown as Array<{ seq: number; payload_json: string | null }>)
    .reduce((max, row) => {
      try {
        const payload = row.payload_json ? JSON.parse(String(row.payload_json)) as Record<string, unknown> : {};
        return typeof payload.ticketId === "string" && ticketIds.has(payload.ticketId)
          ? Math.max(max, Number(row.seq))
          : max;
      } catch {
        return max;
      }
    }, 0);
  if (latestDeliverySeq > latest.seq) return null;

  const passed = evaluateOverallAcceptance(store, {
    itemId, revision, candidates, complete: candidates.length > 0,
  }).passed;
  return passed ? { freezeId: frozen.id, eventSeq: latest.seq, occurredAt: latest.occurredAt } : null;
}

function readOverallAcceptanceOutcomes(store: Store, itemId: string, freezeId: string): Array<{
  seq: number; kind: string; occurredAt: string; payload: Record<string, unknown>;
}> {
  return (store.db.prepare(
    `SELECT seq, kind, occurred_at, payload_json FROM work_item_events
     WHERE item_id=? AND kind IN ('overall_acceptance_passed','overall_acceptance_failed')
     ORDER BY seq`,
  ).all(itemId) as unknown as Array<{
    seq: number; kind: string; occurred_at: string; payload_json: string | null;
  }>).flatMap((row) => {
    try {
      const payload = row.payload_json ? JSON.parse(String(row.payload_json)) as Record<string, unknown> : {};
      return payload.freezeId === freezeId
        ? [{ seq: Number(row.seq), kind: String(row.kind), occurredAt: String(row.occurred_at), payload }]
        : [];
    } catch {
      return [];
    }
  });
}

/** Whether a current, measured pass exists for the latest frozen set. */
export function hasCurrentOverallAcceptance(store: Store, itemId: string, revision: number): boolean {
  return readCurrentOverallAcceptancePass(store, itemId, revision) !== null;
}

/**
 * Stable identity of the current authoritative evaluation state. Replaying acceptance against the
 * same facts reuses one event; a pass → fail → pass cycle writes a new conclusion because the
 * underlying state (rather than the old event alone) changed.
 */
function evaluationStateHash(
  store: Store,
  spec: OverallAcceptanceSpec,
  result: OverallAcceptanceResult,
): string {
  const ticketIds = [...new Set(spec.candidates.flatMap((candidate) => {
    if (candidate.ticketId) return [candidate.ticketId];
    return candidate.ticketIds ?? [];
  }))].sort();
  const ticketSet = new Set(ticketIds);
  const deliveryFacts = store.db.prepare(
    `SELECT seq, kind, occurred_at, payload_json
     FROM work_item_events
     WHERE item_id=? AND kind IN ('delivered','delivery_invalidated')
     ORDER BY seq`,
  ).all(spec.itemId) as unknown as Array<Record<string, unknown>>;
  const state = {
    itemId: spec.itemId,
    revision: spec.revision,
    candidates: spec.candidates,
    result,
    tasks: ticketIds.map((ticketId) => {
      try {
        const task = store.getTask(ticketId);
        return { ticketId, state: task.state, updatedAt: task.updatedAt };
      } catch {
        return { ticketId, state: null, updatedAt: null };
      }
    }),
    deliveryFacts: deliveryFacts.flatMap((row) => {
      let payload: Record<string, unknown>;
      try {
        payload = row.payload_json ? JSON.parse(String(row.payload_json)) as Record<string, unknown> : {};
      } catch {
        return [];
      }
      return typeof payload.ticketId === "string" && ticketSet.has(payload.ticketId)
        ? [{ seq: Number(row.seq), kind: String(row.kind), at: String(row.occurred_at), payload }]
        : [];
    }),
    evidence: ticketIds.map((ticketId) => ({
      ticketId,
      records: store.listEvidence(ticketId).map((record) => ({
        id: record.id, kind: record.kind, sha256: record.sha256, finalHead: record.finalHead,
        finalTree: record.finalTree, checkRunId: record.checkRunId, valid: record.valid,
        createdAt: record.createdAt,
      })),
    })),
    reviews: ticketIds.map((ticketId) => ({ ticketId, report: store.getReviewReport(ticketId) })),
    checks: ticketIds.map((ticketId) => ({
      ticketId,
      runs: store.listCheckRuns(ticketId).map((run) => ({
        id: run.id, status: run.status, exitCode: run.exitCode, finalHead: run.finalHead,
        finalTree: run.finalTree, commandId: run.commandId, startedAt: run.startedAt, endedAt: run.endedAt,
      })),
    })),
  };
  return createHash("sha256").update(JSON.stringify(state)).digest("hex").slice(0, 24);
}

/**
 * Pick the latest attempt for each logical step and retain every standalone/integration ticket.
 * Older attempts stay in history but can never satisfy the current candidate set.
 */
function effectiveTicketRows(store: Store, itemId: string, revision: number): TicketBindingRow[] {
  const rows = store.db.prepare(
    "SELECT ticket_id, step_id, role, attempt FROM work_item_tickets WHERE item_id=? AND revision=?",
  ).all(itemId, revision) as unknown as TicketBindingRow[];
  const selected = new Map<string, TicketBindingRow>();
  for (const row of rows) {
    const key = row.step_id === null ? `ticket:${row.ticket_id}` : `${row.role}:${row.step_id}`;
    const existing = selected.get(key);
    if (!existing || row.attempt > existing.attempt
      || (row.attempt === existing.attempt && row.ticket_id > existing.ticket_id)) {
      selected.set(key, row);
    }
  }
  return [...selected.values()].sort((a, b) =>
    (a.step_id ?? a.ticket_id).localeCompare(b.step_id ?? b.ticket_id) || a.role.localeCompare(b.role));
}

function boundTicketMatches(
  store: Store,
  spec: OverallAcceptanceSpec,
  ticketId: string,
  expectedAttempt?: number,
): boolean {
  const row = store.db.prepare(
    "SELECT ticket_id, item_id, revision, attempt FROM work_item_tickets WHERE ticket_id=?",
  ).get(ticketId) as { ticket_id: string; item_id: string; revision: number; attempt: number } | undefined;
  if (!row || row.item_id !== spec.itemId || Number(row.revision) !== spec.revision) return false;
  return expectedAttempt === undefined || Number(row.attempt) === expectedAttempt;
}

function candidatePasses(store: Store, spec: OverallAcceptanceSpec, candidate: OverallAcceptanceCandidate): boolean {
  if (candidate.kind === "step" || candidate.kind === "combined") {
    const ticketId = candidate.ticketId
      ?? (candidate.id.startsWith("ticket:") ? candidate.id.slice("ticket:".length) : null);
    if (!ticketId || !boundTicketMatches(store, spec, ticketId, candidate.attempt)) return false;
    const fact = readTicketAcceptance(store, ticketId);
    if (fact.verdict !== "valid" || fact.itemId !== spec.itemId || fact.revision !== spec.revision) return false;
    if (candidate.finalHead && fact.finalHead !== candidate.finalHead) return false;
    if (candidate.finalTree && fact.finalTree !== candidate.finalTree) return false;
    return true;
  }

  const ticketIds = candidate.ticketIds ?? effectiveTicketRows(store, spec.itemId, spec.revision).map((row) => row.ticket_id);
  if (ticketIds.length === 0 || !ticketIds.every((ticketId) => boundTicketMatches(store, spec, ticketId))) return false;
  if (candidate.kind === "review") {
    return ticketIds.every((ticketId) => reviewPasses(store, spec, ticketId, candidate));
  }
  if (candidate.kind === "evidence") {
    return ticketIds.every((ticketId) => evidencePasses(store, spec, ticketId, candidate));
  }
  if (candidate.kind === "test") {
    return ticketIds.every((ticketId) => hasPassingCheckRun(store, spec, ticketId, candidate));
  }
  return false;
}

function latestDeliveryFact(store: Store, itemId: string, ticketId: string): DeliveryFactRow | null {
  const rows = store.db.prepare(
    `SELECT kind, payload_json FROM work_item_events
     WHERE item_id=? AND kind IN ('delivered','delivery_invalidated') ORDER BY seq DESC`,
  ).all(itemId) as unknown as DeliveryFactRow[];
  for (const row of rows) {
    try {
      const payload = row.payload_json ? JSON.parse(row.payload_json) as Record<string, unknown> : {};
      if (payload.ticketId === ticketId) return row;
    } catch {
      // A malformed historical row cannot establish a pass.
    }
  }
  return null;
}

function currentDelivery(
  store: Store,
  spec: OverallAcceptanceSpec,
  ticketId: string,
  candidate: OverallAcceptanceCandidate,
): { finalHead: string | null; finalTree: string | null } | null {
  const task = (() => { try { return store.getTask(ticketId); } catch { return null; } })();
  if (!task || task.state !== "DELIVERED") return null;
  const latest = latestDeliveryFact(store, spec.itemId, ticketId);
  if (latest?.kind === "delivery_invalidated") return null;
  if (latest?.kind === "delivered" && latest.payload_json) {
    try {
      const payload = JSON.parse(latest.payload_json) as { finalHead?: string | null; finalTree?: string | null };
      if (candidate.finalHead && payload.finalHead && payload.finalHead !== candidate.finalHead) return null;
      if (candidate.finalTree && payload.finalTree && payload.finalTree !== candidate.finalTree) return null;
      return { finalHead: payload.finalHead ?? null, finalTree: payload.finalTree ?? null };
    } catch {
      return null;
    }
  }
  return { finalHead: null, finalTree: null };
}

function evidencePasses(
  store: Store,
  spec: OverallAcceptanceSpec,
  ticketId: string,
  candidate: OverallAcceptanceCandidate,
): boolean {
  const delivery = currentDelivery(store, spec, ticketId, candidate);
  if (!delivery) return false;
  return store.listEvidence(ticketId).some((evidence) => {
    if (!evidence.valid) return false;
    if (candidate.finalHead && evidence.finalHead !== candidate.finalHead) return false;
    if (candidate.finalTree && evidence.finalTree !== candidate.finalTree) return false;
    if (delivery.finalHead && evidence.finalHead !== delivery.finalHead) return false;
    if (delivery.finalTree && evidence.finalTree !== delivery.finalTree) return false;
    return true;
  });
}

function reviewPasses(
  store: Store,
  spec: OverallAcceptanceSpec,
  ticketId: string,
  candidate: OverallAcceptanceCandidate,
): boolean {
  const delivery = currentDelivery(store, spec, ticketId, candidate);
  if (!delivery) return false;
  const report = (() => { try { return store.getReviewReport(ticketId); } catch { return null; } })();
  if (!report || report.overall !== "PASS") return false;
  if (candidate.finalHead && report.finalHead !== candidate.finalHead) return false;
  if (candidate.finalTree && report.finalTree !== candidate.finalTree) return false;
  const matchingEvidence = store.listEvidence(ticketId).some((evidence) =>
    evidence.valid && evidence.finalHead === report.finalHead && evidence.finalTree === report.finalTree);
  return matchingEvidence && readTicketAcceptance(store, ticketId).verdict === "valid";
}

function hasPassingCheckRun(
  store: Store,
  spec: OverallAcceptanceSpec,
  ticketId: string,
  candidate: OverallAcceptanceCandidate,
): boolean {
  const delivery = currentDelivery(store, spec, ticketId, candidate);
  if (!delivery) return false;
  try {
    return store.listCheckRuns(ticketId).some((run) =>
      run.status === "PASS" && run.exitCode === 0
      && (!candidate.finalHead || run.finalHead === candidate.finalHead)
      && (!candidate.finalTree || run.finalTree === candidate.finalTree));
  } catch {
    return false;
  }
}
