// P1-005: server-side validation for a StopCommand (03-ATOMIC-TASKS.md P1-005).
// The stop entry stays closed when any rejection is present; nothing partial executes.

import {
  STOP_MODES,
  type StopCommand,
  type StopCommandRejection,
} from "@superagent/contracts";

export interface StopValidationContext {
  /** The set of ticket IDs the preview confirmed for this item+revision. */
  confirmedTicketIds: string[];
  /** The project each confirmed ticket belongs to. */
  projectOfTicket: Record<string, string>;
  /** The revision the confirmation was bound to. */
  confirmedRevision: number;
}

/** Validate a StopCommand against the server-confirmed set. Returns rejections, never throws. */
export function validateStopCommand(
  command: StopCommand,
  context: StopValidationContext,
): StopCommandRejection[] {
  const rejections: StopCommandRejection[] = [];

  if (!STOP_MODES.includes(command.mode)) {
    rejections.push({ code: "unknownMode", message: `Unknown stop mode: ${String(command.mode)}.` });
  }
  // "Stop further dispatch" may legitimately confirm an empty in-flight set when the only
  // effect is cancelling undispatched steps. Asking to stop in-flight work with an empty set is
  // contradictory and must stay closed.
  if (command.mode === "stopIncludingInFlight" && command.ticketIds.length === 0) {
    rejections.push({ code: "emptySet", message: "The stop set is empty." });
  }
  if (new Set(command.ticketIds).size !== command.ticketIds.length) {
    rejections.push({ code: "duplicateIds", message: "The stop set contains duplicate ticket IDs." });
  }
  const projects = new Set(command.ticketIds.map((id) => context.projectOfTicket[id]).filter(Boolean));
  if (projects.size > 1) {
    rejections.push({ code: "mixedProjects", message: "The stop set spans more than one project." });
  }
  if (command.revision !== context.confirmedRevision) {
    rejections.push({ code: "missingConfirmVersion", message: "The stop command is not bound to the confirmed revision." });
  }
  // A client-reported set that differs from the server-confirmed set is stale: re-preview required.
  const confirmed = new Set(context.confirmedTicketIds);
  const reported = new Set(command.ticketIds);
  const stale = reported.size !== confirmed.size || [...reported].some((id) => !confirmed.has(id));
  if (stale) {
    rejections.push({ code: "staleSet", message: "The stop set changed after confirmation; re-preview required." });
  }
  return rejections;
}
