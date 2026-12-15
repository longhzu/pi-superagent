import type { UsageRecord } from "@superagent/contracts";

export interface NormalizedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface UsageDiagnostics {
  format: "pi" | "openai" | "codex" | "unknown";
  raw: Record<string, number>;
  computed: Record<string, number>;
  rejectionReason: string | null;
}

export function normalizeUsage(value: unknown): NormalizedUsage | null {
  return inspectUsage(value).usage;
}

export function inspectUsage(value: unknown): { usage: NormalizedUsage | null; diagnostics: UsageDiagnostics } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { usage: null, diagnostics: { format: "unknown", raw: {}, computed: {}, rejectionReason: "usage_not_object" } };
  }
  const raw = value as Record<string, unknown>;
  const details = objectValue(raw.prompt_tokens_details);
  const completionDetails = objectValue(raw.completion_tokens_details);
  const snapshot = {
    ...numericFields(raw, ["input", "output", "cacheRead", "cacheWrite", "total", "totalTokens", "reasoning",
      "prompt_tokens", "completion_tokens", "total_tokens", "prompt_cache_hit_tokens", "cached_tokens", "reasoning_tokens",
      "inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens"]),
    ...prefixedNumericFields(details, "prompt_tokens_details", ["cached_tokens", "cache_write_tokens", "cached_creation_tokens"]),
    ...prefixedNumericFields(completionDetails, "completion_tokens_details", ["reasoning_tokens"]),
  };
  if (["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens"].some((field) => field in raw)) {
    const inputTokens = raw.inputTokens;
    const cachedInputTokens = raw.cachedInputTokens;
    const outputTokens = raw.outputTokens;
    const reasoningOutputTokens = raw.reasoningOutputTokens;
    const computed = {
      input: typeof inputTokens === "number" && typeof cachedInputTokens === "number"
        ? inputTokens - cachedInputTokens : undefined,
      output: outputTokens,
      cacheRead: cachedInputTokens,
      cacheWrite: 0,
      total: typeof inputTokens === "number" && typeof outputTokens === "number"
        ? inputTokens + outputTokens : undefined,
    };
    const validation = validate(computed);
    const invalidReasoning =
      typeof reasoningOutputTokens !== "number" ||
      !Number.isInteger(reasoningOutputTokens) ||
      reasoningOutputTokens < 0 ||
      typeof outputTokens !== "number" ||
      reasoningOutputTokens > outputTokens;
    const rejectionReason = invalidReasoning ? "invalid_fields:reasoningOutputTokens" : validation.reason;
    return {
      usage: invalidReasoning ? null : validation.usage,
      diagnostics: {
        format: "codex",
        raw: snapshot,
        computed: numericFields(computed, ["input", "output", "cacheRead", "cacheWrite", "total"]),
        rejectionReason,
      },
    };
  }
  if ("input" in raw || "cacheRead" in raw) {
    const computed = {
      input: raw.input, output: raw.output, cacheRead: raw.cacheRead ?? 0,
      cacheWrite: raw.cacheWrite ?? 0, total: raw.total ?? raw.totalTokens,
    };
    const validation = validate(computed);
    return { usage: validation.usage, diagnostics: { format: "pi", raw: snapshot, computed: numericFields(computed, ["input", "output", "cacheRead", "cacheWrite", "total"]), rejectionReason: validation.reason } };
  }
  const prompt = raw.prompt_tokens;
  const output = raw.completion_tokens;
  const cacheRead = details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cached_tokens ?? 0;
  const cacheWrite = details?.cache_write_tokens ?? details?.cached_creation_tokens ?? 0;
  const computed = {
    input: typeof prompt === "number" && typeof cacheRead === "number" && typeof cacheWrite === "number"
      ? prompt - cacheRead - cacheWrite : undefined,
    output, cacheRead, cacheWrite, total: raw.total_tokens,
  };
  const validation = validate(computed);
  return { usage: validation.usage, diagnostics: { format: "openai", raw: snapshot, computed: numericFields(computed, ["input", "output", "cacheRead", "cacheWrite", "total"]), rejectionReason: validation.reason } };
}

function validate(value: Record<string, unknown>): { usage: NormalizedUsage | null; reason: string | null } {
  const fields = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
  const invalidFields = fields.filter((field) => typeof value[field] !== "number" || !Number.isInteger(value[field]) || (value[field] as number) < 0);
  if (invalidFields.length > 0) return { usage: null, reason: `invalid_fields:${invalidFields.join(",")}` };
  const usage = Object.fromEntries(fields.map((field) => [field, value[field]])) as unknown as NormalizedUsage;
  if (usage.total === 0) return { usage: null, reason: "zero_total" };
  if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite !== usage.total) return { usage: null, reason: "total_mismatch" };
  return { usage, reason: null };
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function numericFields(value: Record<string, unknown>, fields: string[]): Record<string, number> {
  return Object.fromEntries(fields.flatMap((field) => {
    const number = value[field];
    return typeof number === "number" && Number.isFinite(number) ? [[field, number]] : [];
  }));
}

function prefixedNumericFields(value: Record<string, unknown> | null, prefix: string, fields: string[]): Record<string, number> {
  return value ? Object.fromEntries(Object.entries(numericFields(value, fields)).map(([field, number]) => [`${prefix}.${field}`, number])) : {};
}

export function toUsageRecord(input: {
  role: UsageRecord["role"]; ticketId: string; mandateId: string | null; assignmentId: string | null;
  agentNodeId?: string | null;
  requestId: string; attempt: number; usage: NormalizedUsage; simulated: boolean;
}): UsageRecord {
  return { ...input, agentNodeId: input.agentNodeId ?? null, ...input.usage, createdAt: new Date().toISOString() };
}

export function normalizeFailureSignature(error: string): string {
  return error.toLowerCase().replace(/[a-f0-9]{8,}/gi, "<id>").replace(/\b\d+\b/g, "<n>").replace(/\s+/g, " ").trim().slice(0, 1000);
}

export class RepairTracker {
  private previous: { signature: string; progress: string } | null = null;
  constructor(private readonly maxRounds = 5) {}
  evaluate(round: number, error: string, progressDigest: string): { allowRepair: boolean; reason: string | null } {
    if (round > this.maxRounds) return { allowRepair: false, reason: "Five repair rounds were exhausted." };
    const signature = normalizeFailureSignature(error);
    const repeated = this.previous?.signature === signature && this.previous.progress === progressDigest;
    this.previous = { signature, progress: progressDigest };
    return repeated ? { allowRepair: false, reason: "Same normalized failure repeated without progress for two rounds." } : { allowRepair: true, reason: null };
  }
}

export function evaluateRepairRound(input: {
  round: number;
  error: string;
  progressDigest: string;
  previous: { failureSignature: string; progressDigest: string } | null;
  maxRounds: number;
}): { failureSignature: string; allowRepair: boolean; reason: string | null } {
  const failureSignature = normalizeFailureSignature(input.error);
  if (input.previous?.failureSignature === failureSignature && input.previous.progressDigest === input.progressDigest) {
    return { failureSignature, allowRepair: false, reason: "Same normalized failure repeated without progress for two rounds." };
  }
  if (input.round >= input.maxRounds) {
    return { failureSignature, allowRepair: false, reason: `Verification still failed after ${input.maxRounds} repair rounds.` };
  }
  return { failureSignature, allowRepair: true, reason: null };
}
