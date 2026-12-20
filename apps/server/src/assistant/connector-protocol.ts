// P2-014: the connector protocol allowlist (03-ATOMIC-TASKS.md P2-014).
// Only creating/querying this review copy, opening the window, exporting annotations, submitting a
// registered draft and cleaning up this temporary copy are allowed. Every request validates the
// grant and the parameter schema; a rejected request produces no subprocess.

import type { ReviewGrantAction } from "./connector-pairing.js";

export const CONNECTOR_ACTIONS = [
  "create_review_copy",
  "query_review_copy",
  "open_review_window",
  "export_annotations",
  "submit_draft",
  "cleanup_copy",
] as const;
export type ConnectorAction = (typeof CONNECTOR_ACTIONS)[number];

/** The action each grant action unlocks; an unverified Arca action is never executed. */
const GRANT_TO_CONNECTOR: Record<ReviewGrantAction, ConnectorAction[]> = {
  read_review_description: ["query_review_copy"],
  open_review_copy: ["create_review_copy", "query_review_copy", "open_review_window"],
  export_annotations: ["export_annotations"],
  submit_draft: ["submit_draft"],
  cleanup_copy: ["cleanup_copy"],
};

export interface ConnectorRequest {
  action: string;
  params: Record<string, unknown>;
}

export interface ConnectorValidationResult {
  ok: boolean;
  reason: string | null;
  /** The validated connector action, present when ok. */
  action?: ConnectorAction;
}

const KNOWN_PARAM_KEYS: Record<ConnectorAction, string[]> = {
  create_review_copy: ["itemId", "ticketId", "revision", "candidate"],
  query_review_copy: ["itemId", "ticketId"],
  open_review_window: ["itemId", "ticketId"],
  export_annotations: ["itemId", "ticketId", "candidate"],
  submit_draft: ["itemId", "ticketId", "candidate", "draftId"],
  cleanup_copy: ["itemId"],
};

const REQUIRED_PARAM_KEYS: Record<ConnectorAction, string[]> = {
  create_review_copy: ["itemId", "ticketId", "revision", "candidate"],
  query_review_copy: ["itemId", "ticketId"],
  open_review_window: ["itemId", "ticketId"],
  export_annotations: ["itemId", "ticketId", "candidate"],
  submit_draft: ["itemId", "ticketId", "candidate", "draftId"],
  cleanup_copy: ["itemId"],
};

const ID_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const COMMIT_VALUE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Validate a connector request against the granted action set and the parameter schema. */
export function validateConnectorRequest(
  request: ConnectorRequest,
  grantedActions: ReviewGrantAction[],
): ConnectorValidationResult {
  // Unknown action: refused, no subprocess.
  if (!CONNECTOR_ACTIONS.includes(request.action as ConnectorAction)) {
    return { ok: false, reason: "unknown_action" };
  }
  const action = request.action as ConnectorAction;
  // The action must be unlocked by a granted review action.
  const unlocked = grantedActions.flatMap((grant) => GRANT_TO_CONNECTOR[grant] ?? []);
  if (!unlocked.includes(action)) {
    return { ok: false, reason: "action_not_granted" };
  }
  // Extra fields beyond the known parameter keys are refused.
  const allowedKeys = KNOWN_PARAM_KEYS[action];
  for (const key of Object.keys(request.params)) {
    if (!allowedKeys.includes(key)) return { ok: false, reason: "unexpected_param" };
  }
  // Path traversal and absolute paths in any string parameter are refused.
  for (const value of Object.values(request.params)) {
    if (typeof value !== "string") continue;
    if (value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value)) return { ok: false, reason: "absolute_path" };
    if (value.split(/[\\/]/).includes("..")) return { ok: false, reason: "path_traversal" };
  }
  for (const key of REQUIRED_PARAM_KEYS[action]) {
    const value = request.params[key];
    if (value === undefined || value === null || value === "") return { ok: false, reason: "missing_param" };
    if (key === "revision") {
      if (!Number.isInteger(value) || Number(value) < 1) return { ok: false, reason: "invalid_param" };
    } else if (key === "candidate") {
      if (typeof value !== "string" || !COMMIT_VALUE.test(value)) return { ok: false, reason: "invalid_param" };
    } else if (typeof value !== "string" || !ID_VALUE.test(value)) {
      return { ok: false, reason: "invalid_param" };
    }
  }
  return { ok: true, reason: null, action };
}
