// P0-007: current-step progress and next action, computed only from the current confirmed
// revision's necessary steps. Attempts, tokens and elapsed time are never progress.
// Shares the normalized-fact shape with P0-006 so state and progress cannot contradict.

/** One necessary step of the current revision, already normalized by the backend. */
export interface WorkItemStepFact {
  stepId: string;
  stepKey: string;
  title: string;
  /** The latest attempt's outcome for this step. */
  latestTicketState: string | null;
  /** True when the latest valid attempt is DELIVERED and its evidence is still valid. */
  deliveredWithValidEvidence: boolean;
  /** True when a later valid replacement attempt exists for a failed/skipped/cancelled step. */
  hasValidReplacement: boolean;
  /** Non-necessary steps are excluded by the backend before this function runs. */
  necessary: boolean;
  /** Running/waiting condition of the step's ticket, for the current-action text. */
  runningState: string | null;
}

export interface WorkItemProgress {
  /** null when the item has no steps; never a time/token percentage. */
  done: number | null;
  total: number | null;
  /** Title of a step currently being verified, when exactly one is running. */
  verifyingStep: string | null;
  /** Titles of further necessary steps running in parallel besides the verified one. */
  parallelStepTitles: string[];
  /** What the system is doing right now, in plain words; null when nothing is running. */
  currentAction: string | null;
  /** What happens next and who does it; null when everything is done. */
  nextAction: string | null;
  nextActor: string | null;
  /** True when steps are done but the overall acceptance is still missing. */
  awaitingOverallAcceptance: boolean;
}

const DONE_STATES = new Set(["DELIVERED"]);

/** Compute progress for one work item from its normalized step facts. */
export function computeWorkItemProgress(steps: WorkItemStepFact[]): WorkItemProgress {
  const necessary = steps.filter((s) => s.necessary);
  if (necessary.length === 0) {
    return {
      done: null, total: null, verifyingStep: null, parallelStepTitles: [],
      currentAction: null, nextAction: null, nextActor: null, awaitingOverallAcceptance: false,
    };
  }

  const doneSteps = necessary.filter((s) => s.deliveredWithValidEvidence && DONE_STATES.has(s.latestTicketState ?? ""));
  const done = doneSteps.length;
  const total = necessary.length;

  // A step counts only when its latest valid attempt is delivered with valid evidence;
  // failed/skipped/cancelled/withdrawn do not count, and old failed attempts never
  // override the latest valid delivery.
  const runningSteps = necessary.filter((s) => !s.deliveredWithValidEvidence &&
    (s.runningState !== null || (s.latestTicketState !== null &&
      ["PREPARING", "RUNNING", "VERIFYING", "REVIEWING", "WAITING_REVIEW", "WAITING_INPUT", "WAITING_TRIGGER"].includes(s.latestTicketState))));
  const verifying = runningSteps.filter((s) => s.latestTicketState === "VERIFYING" || s.runningState === "VERIFYING");
  const running = runningSteps.filter((s) => s.latestTicketState === "RUNNING" || s.latestTicketState === "PREPARING");

  // The verifying step is the most advanced fact and leads the current-action text;
  // parallel steps are listed separately.
  const currentAction = verifying.length > 0
    ? `正在验证「${verifying[0]!.title}」`
    : running.length > 0
      ? `正在执行「${running[0]!.title}」`
      : runningSteps.length > 0
        ? `等待「${runningSteps[0]!.title}」的条件`
        : null;

  // Next step: the first necessary step not yet done, in backend order.
  const nextStep = necessary.find((s) => !s.deliveredWithValidEvidence);
  const allDone = done === total;
  const nextAction = allDone
    ? null
    : nextStep
      ? `下一步：「${nextStep.title}」`
      : null;
  const nextActor = nextAction ? "system" : null;

  return {
    done, total,
    verifyingStep: verifying.length > 0 ? verifying[0]!.title : null,
    parallelStepTitles: verifying.length > 0
      ? runningSteps.filter((s) => s !== verifying[0]).map((s) => s.title)
      : runningSteps.map((s) => s.title),
    currentAction,
    nextAction,
    nextActor,
    awaitingOverallAcceptance: allDone,
  };
}
