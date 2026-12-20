// P1-005 shared DTOs: goal-level stop and per-ticket receipts (03-ATOMIC-TASKS.md P1-005).
// Transport contract only: no Scheduler calls, no worker processes, no DB rows.

/** The two stop scopes. There is no "stop everything" fuzzy boolean. */
export const STOP_MODES = ["stopFurtherDispatch", "stopIncludingInFlight"] as const;
export type StopMode = (typeof STOP_MODES)[number];

/** The per-ticket outcome of a stop request. A timeout is never "stopped". */
export const TICKET_STOP_RESULTS = ["stopped", "processing", "failed", "unknown"] as const;
export type TicketStopResult = (typeof TICKET_STOP_RESULTS)[number];

/** One in-flight or undispatched ticket shown in a stop preview. */
export interface StopPreviewTicket {
  ticketId: string;
  title: string;
  state: string;
  /** True when the ticket has an external operation whose side effects cannot be revoked. */
  externalRisk: boolean;
}

/** The server-computed preview shown before a stop is confirmed. Never "the first active ticket". */
export interface StopPreview {
  itemId: string;
  revision: number;
  projectId: string;
  projectTitle: string;
  itemTitle: string;
  /** Undispatched steps that would lose further-dispatch eligibility. */
  undispatchedStepIds: string[];
  /** Real in-flight tickets, each with its own scope, never collapsed into one boolean. */
  inFlightTickets: StopPreviewTicket[];
  /** The confirmed revision+mode+ID set a StopCommand must bind to; changes invalidate it. */
  confirmToken: string;
  canConfirm: boolean;
}

/** A committed stop request. The server signs/persists revision, mode and the ticket ID set. */
export interface StopCommand {
  itemId: string;
  revision: number;
  mode: StopMode;
  ticketIds: string[];
  confirmToken: string;
}

/** The immutable per-ticket receipt of a stop request. History is never overwritten. */
export interface TicketStopReceipt {
  ticketId: string;
  itemId: string;
  revision: number;
  result: TicketStopResult;
  at: string;
  sourceId: string;
  note: string | null;
}

/** Validation failures for a StopCommand; the stop entry stays closed when any are present. */
export interface StopCommandRejection {
  code: "emptySet" | "mixedProjects" | "duplicateIds" | "unknownMode" | "missingConfirmVersion" | "staleSet";
  message: string;
}
