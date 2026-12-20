// P1-001 shared DTO: goal-ambiguity verdict (01-ARCHITECTURE.md / 03-ATOMIC-TASKS.md P1-001).
// Transport contract only: no model calls, no plan steps, no default business behaviour.

export const GOAL_AMBIGUITY_RESULTS = ["clear", "ambiguous", "unsafe"] as const;
export type GoalAmbiguityResult = (typeof GOAL_AMBIGUITY_RESULTS)[number];

/** The dimension an ambiguity verdict turns on; the clarifying question asks exactly one. */
export const GOAL_AMBIGUITY_DIMENSIONS = [
  "dataScope",
  "externalSend",
  "mergeOrPublish",
  "multipleCandidates",
  "destructiveScope",
  "emptyGoal",
] as const;
export type GoalAmbiguityDimension = (typeof GOAL_AMBIGUITY_DIMENSIONS)[number];

/**
 * A verdict over a user goal. `question` is present iff the result is "ambiguous" and asks a
 * single focused decision; `reasons` are stable, replayable dimension keys, never free text from
 * a model. Destructive readings are never auto-selected: they resolve to "unsafe" or "ambiguous".
 */
export interface GoalAmbiguityVerdict {
  result: GoalAmbiguityResult;
  question: string | null;
  reasons: GoalAmbiguityDimension[];
}
