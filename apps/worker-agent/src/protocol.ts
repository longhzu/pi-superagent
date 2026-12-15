import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CONTROL_PROTOCOL_VERSION } from "@superagent/contracts";
import { z } from "zod";

export class WorkerPredispatchError extends Error {
  readonly predispatch = true;

  constructor(message: string) {
    super(message);
    this.name = "WorkerPredispatchError";
  }
}

const base = {
  schemaVersion: z.literal(CONTROL_PROTOCOL_VERSION), operationId: z.string().uuid(), ticketId: z.string().min(1),
  assignmentId: z.string().uuid(), leaseGeneration: z.number().int().positive(),
  workerSlot: z.string().regex(/^worker-[1-8]$/).optional(),
  agentNodeId: z.string().uuid().optional(),
  agentMode: z.enum(["worker", "read_only"]).optional(),
  agentRole: z.enum(["standard", "coordinator"]).optional(),
  allowedRoots: z.array(z.string().min(1).max(256)).min(1).max(64).optional(),
  executor: z.enum(["pi", "codex", "claude", "opencode"]).optional(),
  profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).nullish(),
  profile: z.object({
    profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    executorKind: z.enum(["pi", "codex", "claude", "opencode"]),
    purpose: z.enum(["worker", "reviewer"]),
    riskTier: z.enum(["standard", "high"]),
    requestedModelAlias: z.string().min(1).max(120),
    resolvedProvider: z.string().min(1).max(120),
    resolvedModelId: z.string().min(1).max(160),
    requestedReasoning: z.string().min(1).max(40),
    effectiveReasoning: z.string().min(1).max(40),
    metered: z.boolean(),
    status: z.enum(["VERIFIED", "UNVERIFIED", "UNSUPPORTED"]),
    adapterVersion: z.string().min(1).max(80),
    capabilityHash: z.string().length(64),
  }).strict().nullish(),
};
const paths = {
  workspacePath: z.string().min(1), workspaceDigest: z.string().length(64),
  mandatePath: z.string().min(1), commandRuntimePath: z.string().min(1),
};
const runtime = {
  brokerToken: z.string().min(20), brokerPort: z.number().int().positive(), soulPath: z.string(), gateExtensionPath: z.string(),
  piCliPath: z.string(), nodeExecutable: z.string(), powerShellExecutable: z.string(), workerHome: z.string(),
  workerEnvironment: z.record(z.string(), z.string()),
  codexCliPath: z.string().optional(),
  codexHomePath: z.string().optional(),
};

export const workerRequestSchema = z.discriminatedUnion("type", [
  z.object({ ...base, ...paths, type: z.literal("prepare") }).strict(),
  z.object({ ...base, ...paths, ...runtime, approvalHash: z.string().length(64), resumeSessionPath: z.string().nullish(), resumeCursor: z.string().nullish(), prompt: z.string().max(4_000_000).optional(), type: z.literal("start") }).strict(),
  z.object({ ...base, type: z.literal("stop") }).strict(),
  z.object({ ...base, type: z.literal("status") }).strict(),
  z.object({ ...base, type: z.literal("deliverInput"), inputId: z.string().min(1), body: z.string().min(1).max(12000), approvalHash: z.string().length(64) }).strict(),
  z.object({ ...base, type: z.literal("wakeAgent"), approvalHash: z.string().length(64), reason: z.string().min(1).max(4000) }).strict(),
  z.object({
    ...base, type: z.literal("answerPendingAction"), actionId: z.string(), inputDigest: z.string().length(64),
    approvalHash: z.string().length(64), decision: z.enum(["APPROVED", "DENIED"]),
    remember: z.boolean().optional(), rememberedBy: z.string().min(1).max(120).optional(),
  }).strict(),
  z.object({ ...base, type: z.literal("verify"), approvalHash: z.string().length(64), checkRunId: z.string().uuid(), commandId: z.string(), workspacePath: z.string(), mandatePath: z.string(), commandRuntimePath: z.string(), finalHead: z.string(), finalTree: z.string(), powerShellExecutable: z.string(), workerHome: z.string(), workerEnvironment: z.record(z.string(), z.string()) }).strict(),
  z.object({ ...base, ...runtime, type: z.literal("review"), approvalHash: z.string().length(64), workspacePath: z.string(), mandatePath: z.string(), commandRuntimePath: z.string(), prompt: z.string().max(4_000_000) }).strict(),
  z.object({
    ...base, type: z.literal("startJob"), approvalHash: z.string().length(64), jobId: z.string().uuid(),
    commandId: z.string().min(1), workspacePath: z.string(), mandatePath: z.string(), commandRuntimePath: z.string(),
    logPath: z.string().min(1), timeoutMs: z.number().int().min(1000).max(300000),
    powerShellExecutable: z.string(), workerHome: z.string(), workerEnvironment: z.record(z.string(), z.string()),
  }).strict(),
  z.object({ ...base, type: z.literal("jobStatus"), jobId: z.string().uuid() }).strict(),
  z.object({ ...base, type: z.literal("stopJob"), jobId: z.string().uuid() }).strict(),
]);
export type WorkerRequest = z.infer<typeof workerRequestSchema>;

interface StoredOperation {
  state: "PENDING" | "ACKNOWLEDGED" | "FAILED";
  response?: unknown;
  predispatchFailure?: boolean;
  error?: string;
}

export class OperationStore {
  private readonly records = new Map<string, StoredOperation>();
  private readonly filePath: string;
  constructor(workerHome: string) {
    const directory = path.join(workerHome, "superagent-state");
    mkdirSync(directory, { recursive: true });
    this.filePath = path.join(directory, "operations.json");
    try {
      const values = JSON.parse(readFileSync(this.filePath, "utf8")) as Array<[string, StoredOperation]>;
      if (!Array.isArray(values)) throw new Error("Operation history is not an array.");
      for (const [id, value] of values) {
        if (typeof id !== "string" || !value || !["PENDING", "ACKNOWLEDGED", "FAILED"].includes(value.state)) {
          throw new Error("Operation history entry is invalid.");
        }
        this.records.set(id, value);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("Worker operation history is unreadable; refusing to risk replay.");
    }
  }
  replay(id: string): unknown | null {
    const record = this.records.get(id);
    if (!record) return null;
    if (record.state === "FAILED" && record.predispatchFailure === true) return null;
    if (record.state !== "ACKNOWLEDGED") throw new Error(`Operation ${id} has an unknown persisted outcome; replay denied.`);
    return record.response ?? null;
  }
  begin(id: string): void {
    const existing = this.records.get(id);
    if (existing && !(existing.state === "FAILED" && existing.predispatchFailure === true)) {
      throw new Error("Operation already exists.");
    }
    this.records.set(id, { state: "PENDING" });
    this.persist();
  }
  failPredispatch(id: string, error: string): void {
    const record = this.records.get(id);
    if (!record || record.state !== "PENDING") return;
    this.records.set(id, { state: "FAILED", predispatchFailure: true, error: error.slice(0, 1000) });
    this.persist();
  }
  complete(id: string, response: unknown): void {
    this.records.set(id, { state: "ACKNOWLEDGED", response });
    this.persist();
  }
  private persist(): void {
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify([...this.records]), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.filePath);
  }
}
