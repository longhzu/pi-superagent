// P0-008: stable focus selection for the assistant home. Order:
// explicit user choice -> last focus in the same project -> awaiting-your-decision ->
// blocked -> most recent activity. Ties break by ID descending. No title guessing,
// no cross-project or unauthorized candidates, and an empty set yields an empty focus.

export interface FocusCandidate {
  id: string;
  projectId: string;
  /** True when the actor explicitly selected this item and still may view it. */
  explicitlySelected: boolean;
  /** True when this item was the actor's last focus in the same project. */
  lastFocusInProject: boolean;
  state: "NEEDS_YOU" | "BLOCKED" | "ACTIVE" | "QUEUED" | "ACCEPTED" | "CANCELLED";
  /** True when the candidate is inside the authorized scope (project/session permission). */
  authorized: boolean;
  /** Last activity instant (UTC ISO or epoch ms); used only as the final tiebreaker. */
  lastActivityAt: string | number;
}

export interface FocusSelection {
  focusId: string | null;
  /** Why this candidate won; null for an empty focus. */
  reason: "explicit" | "last-focus" | "needs-you" | "blocked" | "recent" | null;
}

function activityMs(value: string | number): number {
  return typeof value === "number" ? value : Date.parse(value);
}

/**
 * Pick the stable focus from authorized candidates. `preferredFocusId` is the caller-supplied
 * explicit choice (query focusId or stored last focus); it only wins when the item is present
 * and authorized, otherwise the selection falls through to the order.
 */
export function selectFocus(candidates: FocusCandidate[], preferredFocusId?: string | null): FocusSelection {
  const authorized = candidates.filter((c) => c.authorized);
  if (authorized.length === 0) return { focusId: null, reason: null };

  // 1. Explicit choice: must still be authorized and present; polling never changes it.
  if (preferredFocusId) {
    const explicit = authorized.find((c) => c.id === preferredFocusId);
    if (explicit) {
      const wasStored = explicit.lastFocusInProject;
      return { focusId: explicit.id, reason: wasStored ? "last-focus" : "explicit" };
    }
  }

  // 2. Last focus in the same project.
  const lastFocus = authorized.find((c) => c.lastFocusInProject);
  if (lastFocus) return { focusId: lastFocus.id, reason: "last-focus" };

  // 3. Awaiting your decision (most recent first, ID descending on ties).
  const needsYou = authorized.filter((c) => c.state === "NEEDS_YOU");
  if (needsYou.length > 0) {
    const winner = [...needsYou].sort((a, b) =>
      activityMs(b.lastActivityAt) - activityMs(a.lastActivityAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0]!;
    return { focusId: winner.id, reason: "needs-you" };
  }

  // 4. Blocked.
  const blocked = authorized.filter((c) => c.state === "BLOCKED");
  if (blocked.length > 0) {
    const winner = [...blocked].sort((a, b) =>
      activityMs(b.lastActivityAt) - activityMs(a.lastActivityAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0]!;
    return { focusId: winner.id, reason: "blocked" };
  }

  // 5. Most recent activity among everything else.
  const winner = [...authorized].sort((a, b) =>
    activityMs(b.lastActivityAt) - activityMs(a.lastActivityAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0]!;
  return { focusId: winner.id, reason: "recent" };
}
