// P0-011: strict validation for the new assistant-home query and read-cursor inputs, plus a
// stable mapping of domain errors to HTTP status and error codes. No arbitrary actor from query
// parameters; no absolute paths or credentials in error messages.

import { z } from "zod";
import { WORK_ITEM_ERROR_STATUS, type WorkItemErrorCode } from "@superagent/contracts";
import { computePeriodBounds } from "./work-item-period.js";
import { WorkItemScopeError } from "./work-item-scope.js";

export const workItemListQuerySchema = z.object({
  projectId: z.string().min(1).max(120).optional(),
  sessionId: z.string().min(1).max(120).optional(),
  focusId: z.string().min(1).max(120).optional(),
  role: z.enum(["owner", "participant", "project"]).default("owner"),
  metric: z.enum(["created", "accepted", "participated", "current"]).default("created"),
  period: z.enum(["today", "week", "lastWeek", "month", "custom"]).default("today"),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  state: z.enum(["ACCEPTED", "CANCELLED", "NEEDS_YOU", "BLOCKED", "ACTIVE", "QUEUED"]).optional(),
  q: z.string().min(1).max(200).optional(),
  snapshot: z.string().min(1).max(4096).optional(),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).refine((value) => value.period !== "custom" || (value.from !== undefined && value.to !== undefined), {
  message: "custom period requires from and to",
});

export const workItemReadCursorSchema = z.object({
  scopeKey: z.string().min(1).max(200),
  seenSeq: z.number().int().min(0),
  snapshot: z.string().min(1).max(4096),
});

export type WorkItemListQuery = z.infer<typeof workItemListQuerySchema>;
export type WorkItemReadCursorBody = z.infer<typeof workItemReadCursorSchema>;

/** Domain errors raised by the assistant query layer, mapped to stable codes. */
export class WorkItemQueryError extends Error {
  readonly code: WorkItemErrorCode;
  constructor(code: WorkItemErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Validate list query params; throws WorkItemQueryError(INVALID_ARGUMENT) with a stable message. */
export function validateListQuery(raw: Record<string, unknown>): WorkItemListQuery {
  const parsed = workItemListQuerySchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new WorkItemQueryError("INVALID_ARGUMENT", `Invalid query: ${first?.path.join(".") ?? "?"}: ${first?.message ?? "invalid value"}.`);
  }
  const value = parsed.data;
  if (value.period === "custom") {
    try {
      computePeriodBounds({ period: "custom", ...(value.from !== undefined ? { from: value.from } : {}), ...(value.to !== undefined ? { to: value.to } : {}) });
    } catch (cause) {
      throw new WorkItemQueryError("INVALID_ARGUMENT", `Invalid custom period: ${(cause as Error).message}`);
    }
  }
  return value;
}

/** Validate the read-cursor body. */
export function validateReadCursor(raw: unknown): WorkItemReadCursorBody {
  const parsed = workItemReadCursorSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new WorkItemQueryError("INVALID_ARGUMENT", `Invalid read cursor: ${first?.path.join(".") ?? "?"}: ${first?.message ?? "invalid value"}.`);
  }
  return parsed.data;
}

/** Map any thrown value to a stable HTTP reply; never leaks paths, credentials or SQL text. */
export function toWorkItemErrorResponse(cause: unknown): { status: number; body: { error: { code: WorkItemErrorCode; message: string } } } {
  if (cause instanceof WorkItemQueryError) {
    return { status: WORK_ITEM_ERROR_STATUS[cause.code], body: { error: { code: cause.code, message: cause.message } } };
  }
  if (cause instanceof WorkItemScopeError) {
    const code: WorkItemErrorCode = cause.status === 401 ? "UNAUTHENTICATED"
      : cause.status === 403 ? "FORBIDDEN" : "NOT_FOUND";
    return {
      status: WORK_ITEM_ERROR_STATUS[code],
      body: { error: { code, message: cause.status === 403 ? "Requested scope is not permitted." : cause.message } },
    };
  }
  const code = cause instanceof z.ZodError ? "INVALID_ARGUMENT" : "UNAVAILABLE";
  return {
    status: WORK_ITEM_ERROR_STATUS[code],
    body: { error: { code, message: code === "INVALID_ARGUMENT" ? "Invalid request." : "The assistant query is temporarily unavailable." } },
  };
}
