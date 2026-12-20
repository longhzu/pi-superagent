// P1-012 shared DTOs: overall-acceptance candidate contract (03-ATOMIC-TASKS.md P1-012).
// Transport contract only: no DeliveryService re-run, no model self-report, no auto-publish.

/** The kind of artefact an overall-acceptance candidate represents. */
export const OVERALL_ACCEPTANCE_KINDS = ["step", "combined", "test", "review", "evidence"] as const;
export type OverallAcceptanceKind = (typeof OVERALL_ACCEPTANCE_KINDS)[number];

/** One candidate artefact and the condition that makes it pass. */
export interface OverallAcceptanceCandidate {
  kind: OverallAcceptanceKind;
  /** Stable id: a step id, a combined-behaviour id, a check-run id, or an evidence ref. */
  id: string;
  /** Exact ticket bound when this candidate was frozen; evaluators never substitute a later attempt. */
  ticketId?: string;
  /** Ticket attempt captured at freeze time. */
  attempt?: number;
  /** Exact frozen candidate identity, when one was already present at freeze time. */
  finalHead?: string | null;
  finalTree?: string | null;
  /** Exact ticket set covered by a review/evidence candidate. */
  ticketIds?: string[];
  /** Required candidates must all pass; optional ones never block. */
  required: boolean;
  /** Human-readable pass condition, never model-generated free text. */
  passCondition: string;
}

/** The complete candidate set for one revision. `complete=false` means the set could not be
 * enumerated, so no executable acceptance is produced. */
export interface OverallAcceptanceSpec {
  itemId: string;
  revision: number;
  candidates: OverallAcceptanceCandidate[];
  complete: boolean;
}

/** The evaluated result. A single Ticket DELIVERED never equals combined pass. */
export interface OverallAcceptanceResult {
  passed: boolean;
  /** Stable reasons for every failure, including the first missing required artefact. */
  reasons: string[];
  /** Required candidate ids that are missing or not passed. */
  missingRequired: string[];
}
