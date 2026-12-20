// P0-030: normalize the authoritative delivery/check/review/invalidation facts already stored
// by DeliveryService and Store into query-consumable "valid / invalidated / unverified" facts.
// No second scorer: commands, file hashes and the review model are never re-run here. Dates come
// from the stored evidence, never from tasks.updated_at or a bare DELIVERED boolean.

import type { Store } from "../store/store.js";

export type AcceptanceVerdict = "valid" | "invalidated" | "unverified";

/** One ticket's acceptance fact as the query layer consumes it. */
export interface TicketAcceptanceFact {
  ticketId: string;
  verdict: AcceptanceVerdict;
  /** Safe references only; null when unverified. */
  finalHead: string | null;
  finalTree: string | null;
  /** When the authoritative delivery was recorded, from stored facts. */
  deliveredAt: string | null;
  /** When the latest invalidation was recorded, when any. */
  invalidatedAt: string | null;
  /** Why the verdict is not valid; empty for a valid delivery. */
  reasons: string[];
  /** The work item this ticket maps to, when mapped. */
  itemId: string | null;
  revision: number | null;
}

/** Whether the item's necessary steps all pass but the overall acceptance is still missing. */
export interface ItemAcceptanceGap {
  itemId: string;
  awaitingOverallAcceptance: boolean;
  reasons: string[];
}

/**
 * Read one ticket's authoritative acceptance facts. A ticket is "valid" only when it is
 * DELIVERED, has a still-valid review report whose finalHead/finalTree match valid evidence,
 * and no later invalidation. Anything missing or conflicting is "unverified" (strict), and a
 * recorded withdrawal is "invalidated" with its history kept.
 */
export function readTicketAcceptance(store: Store, ticketId: string): TicketAcceptanceFact {
  const task = (() => { try { return store.getTask(ticketId); } catch { return null; } })();
  const mapping = store.db.prepare(
    "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
  ).get(ticketId) as unknown as { item_id: string; revision: number } | undefined;
  const base = {
    ticketId, finalHead: null, finalTree: null, deliveredAt: null, invalidatedAt: null,
    itemId: mapping ? String(mapping.item_id) : null,
    revision: mapping ? Number(mapping.revision) : null,
  };
  if (!task) {
    return { ...base, verdict: "unverified", reasons: ["ticket not found or not visible"] };
  }
  // The authoritative facts in seq order: the newest one decides, history stays visible.
  const deliveryFacts = mapping
    ? (store.db.prepare(
        `SELECT seq, kind, occurred_at, payload_json FROM work_item_events
         WHERE item_id=? AND kind IN ('delivered','delivery_invalidated') ORDER BY seq`,
      ).all(String(mapping.item_id)) as unknown as Array<{
        seq: number; kind: string; occurred_at: string; payload_json: string | null;
      }>).flatMap((row) => {
        try {
          const payload = row.payload_json ? JSON.parse(String(row.payload_json)) as Record<string, unknown> : {};
          return payload.ticketId === ticketId
            ? [{ seq: Number(row.seq), kind: String(row.kind), occurredAt: String(row.occurred_at), payload }]
            : [];
        } catch {
          return [];
        }
      })
    : [];
  const latest = deliveryFacts[deliveryFacts.length - 1];
  if (latest && latest.kind === "delivery_invalidated") {
    return {
      ...base, verdict: "invalidated",
      finalHead: (latest.payload.finalHead as string | null) ?? null,
      finalTree: (latest.payload.finalTree as string | null) ?? null,
      invalidatedAt: latest.occurredAt,
      reasons: ["delivery evidence was withdrawn"],
    };
  }
  if (task.state !== "DELIVERED") {
    return { ...base, verdict: "unverified", reasons: [`ticket state is ${task.state}, not DELIVERED`] };
  }
  const report = store.getReviewReport(ticketId);
  if (!report) {
    return { ...base, verdict: "unverified", reasons: ["no still-valid review report"] };
  }
  if (report.overall !== "PASS") {
    return {
      ...base, verdict: "unverified", reasons: [`review report overall result is ${report.overall}`],
      finalHead: report.finalHead, finalTree: report.finalTree,
    };
  }
  if (latest?.kind === "delivered") {
    const deliveredHead = latest.payload.finalHead;
    const deliveredTree = latest.payload.finalTree;
    if ((typeof deliveredHead === "string" && deliveredHead !== report.finalHead)
      || (typeof deliveredTree === "string" && deliveredTree !== report.finalTree)) {
      return {
        ...base, verdict: "unverified", reasons: ["delivery fact does not match the review report"],
        finalHead: report.finalHead, finalTree: report.finalTree,
      };
    }
  }
  const evidence = store.listEvidence(ticketId).filter((record) => record.valid);
  if (evidence.length === 0) {
    return { ...base, verdict: "unverified", reasons: ["no valid delivery evidence"], finalHead: report.finalHead, finalTree: report.finalTree };
  }
  // The report must bind to evidence that is still valid at the same candidate identity.
  const matchingEvidence = evidence.some((record) =>
    (record.finalHead === null || record.finalHead === report.finalHead) &&
    (record.finalTree === null || record.finalTree === report.finalTree));
  if (!matchingEvidence) {
    return {
      ...base, verdict: "unverified", reasons: ["review report does not match any valid evidence"],
      finalHead: report.finalHead, finalTree: report.finalTree,
    };
  }
  const deliveredEvent = latest?.kind === "delivered" ? latest : null;
  return {
    ...base, verdict: "valid",
    finalHead: report.finalHead, finalTree: report.finalTree,
    deliveredAt: deliveredEvent?.occurredAt ?? null,
    reasons: [],
  };
}

/**
 * Whether the item has all necessary steps delivered but no overall acceptance record. P0 has no
 * overall-acceptance ticket type yet, so a fully-delivered item reports the gap honestly.
 */
export function readOverallAcceptanceGap(store: Store, itemId: string, necessaryTicketIds: string[]): ItemAcceptanceGap {
  const facts = necessaryTicketIds.map((ticketId) => readTicketAcceptance(store, ticketId));
  const allValid = facts.length > 0 && facts.every((fact) => fact.verdict === "valid");
  const overall = store.listWorkItemEvents({ itemId, kind: "overall_acceptance_passed" });
  return {
    itemId,
    awaitingOverallAcceptance: allValid && overall.length === 0,
    reasons: allValid && overall.length === 0 ? ["steps delivered; overall acceptance not recorded"] : [],
  };
}
