// P0-033: resolve the unique actor, scope and visibility for an assistant-home request.
// The actor comes from the authenticated Panel session, never from a query parameter. The
// deployment is a single Administrator today; the actor field records real origin, not a
// fictional RBAC. Invisible IDs are indistinguishable from missing ones (404, no leak).

import type { Store } from "../store/store.js";
import type { AssistantSession } from "@superagent/contracts";

export interface WorkItemScope {
  actor: string;
  scopeKey: "global" | `project:${string}`;
  projectId: string | null;
  sessionId: string | null;
  /** Projects this request may see. */
  visibleProjectIds: string[];
}

export class WorkItemScopeError extends Error {
  readonly status: 401 | 403 | 404;
  constructor(status: 401 | 403 | 404, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Resolve the scope for a request. `registeredProjectIds` comes from the server config, never
 * from the client. A project session must match its projectId; an unknown session or a session
 * of another actor is refused; a project parameter that is not registered is refused.
 */
export function resolveWorkItemScope(input: {
  actor: string;
  store: Store;
  registeredProjectIds: readonly string[];
  sessionId?: string | null;
  projectId?: string | null;
  featureEnabled?: boolean;
}): WorkItemScope {
  const actor = input.actor.trim();
  if (!actor) throw new WorkItemScopeError(401, "Authentication is required.");
  if (input.featureEnabled === false) throw new WorkItemScopeError(403, "The assistant feature is disabled.");

  const registered = new Set(input.registeredProjectIds);
  let session: AssistantSession | null = null;
  if (input.sessionId) {
    session = input.store.getAssistantSession(input.sessionId, actor);
    if (!session) {
      // Unknown or another actor's session: indistinguishable from "not found".
      throw new WorkItemScopeError(404, "Session not found.");
    }
    if (session.state === "CLOSED") throw new WorkItemScopeError(404, "Session not found.");
  }

  // A project parameter must be registered; a project session must match it.
  if (input.projectId && !registered.has(input.projectId)) {
    throw new WorkItemScopeError(404, "Project not found.");
  }
  if (session && session.scope === "project" && session.projectId && input.projectId && input.projectId !== session.projectId) {
    throw new WorkItemScopeError(403, "The session belongs to another project.");
  }
  if (session && session.scope === "project" && session.projectId && !registered.has(session.projectId)) {
    throw new WorkItemScopeError(403, "The session project is not registered.");
  }

  const projectId = session?.scope === "project" ? session.projectId : (input.projectId ?? null);
  const visibleProjectIds = projectId ? [projectId] : [...registered];
  return {
    actor,
    scopeKey: projectId ? `project:${projectId}` : "global",
    projectId,
    sessionId: session?.id ?? null,
    visibleProjectIds,
  };
}

/**
 * Check that a work item is visible in the scope without leaking whether it exists: an item
 * outside the visible projects is reported as not found, never as forbidden.
 */
export function assertItemVisible(store: Store, scope: WorkItemScope, itemId: string): boolean {
  const item = store.getWorkItem(itemId);
  if (!item) return false;
  return scope.visibleProjectIds.includes(item.projectId);
}
