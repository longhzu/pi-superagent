// The shared Hindsight bank: one bank for the assistant and every executor, with each record still
// carrying its project tag so recall stays project-scoped. The bank is separate from the project memory
// bank (`bankId`), never touches other banks, and fails closed when the provider is absent or the
// `hindsight` Feature Flag is off.
import type {
  MemoryDataCategory,
  SemanticMemoryHealth,
  SemanticMemoryRecord,
  SemanticMemoryRetainInput,
} from "@superagent/contracts";

export type SharedMemoryRole = "assistant" | "executor";

export interface SharedMemoryRetainInput {
  projectId: string;
  ticketId?: string | null;
  role: SharedMemoryRole;
  dataCategory: MemoryDataCategory;
  summary: string;
  /** Caller-side stable reference. The role prefix keeps assistant and executor documents distinct. */
  sourceRefId: string;
}

export interface SharedMemoryRetainResult {
  record: SemanticMemoryRecord | null;
  available: boolean;
  reason: string | null;
}

export interface SharedMemoryRecallResult {
  records: SemanticMemoryRecord[];
  available: boolean;
  reason: string | null;
}

/** What callers depend on. SharedMemory satisfies it; tests can supply a stub. */
export interface SharedMemoryLike {
  retain(input: SharedMemoryRetainInput): Promise<SharedMemoryRetainResult>;
  recall(scope: { projectId: string; query: string; limit?: number }): Promise<SharedMemoryRecallResult>;
  health?(): Promise<SemanticMemoryHealth>;
}

export interface SharedMemoryBackend {
  health(): Promise<SemanticMemoryHealth>;
  retain(input: SemanticMemoryRetainInput): Promise<SemanticMemoryRecord | null>;
  recall(scope: { projectId: string; query: string; limit?: number }): Promise<SemanticMemoryRecord[]>;
  ensureBank?(): Promise<{ created: boolean }>;
}

export class SharedMemory implements SharedMemoryLike {
  private bankReady = false;

  constructor(
    private readonly backend: SharedMemoryBackend,
    readonly bankId: string,
    private readonly enabled: () => boolean = () => true,
  ) {}

  async health(): Promise<SemanticMemoryHealth> {
    const probe = await this.backend.health();
    return { ...probe, provider: "hindsight-shared" };
  }

  async retain(input: SharedMemoryRetainInput): Promise<SharedMemoryRetainResult> {
    if (!this.enabled()) return { record: null, available: false, reason: "Shared memory is disabled by the hindsight Feature Flag." };
    if (!input.summary.trim()) return { record: null, available: false, reason: "Shared memory summary is empty." };
    try {
      if (!this.bankReady) {
        if (typeof this.backend.ensureBank === "function") await this.backend.ensureBank();
        this.bankReady = true;
      }
      const record = await this.backend.retain({
        projectId: input.projectId, ticketId: input.ticketId ?? null, dataCategory: input.dataCategory,
        summary: input.summary, sourceRefId: `${input.role}-${input.sourceRefId}`, role: input.role,
      });
      return {
        record,
        available: true,
        reason: record === null ? "The provider did not confirm the write by reading it back." : null,
      };
    } catch (error) {
      return { record: null, available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async recall(scope: { projectId: string; query: string; limit?: number }): Promise<SharedMemoryRecallResult> {
    if (!this.enabled()) return { records: [], available: false, reason: "Shared memory is disabled by the hindsight Feature Flag." };
    if (!scope.projectId.trim()) return { records: [], available: false, reason: "Shared memory recall requires a project." };
    try {
      const probe = await this.backend.health();
      if (!probe.available) return { records: [], available: false, reason: probe.reason };
      const records = await this.backend.recall(scope);
      return { records, available: true, reason: null };
    } catch (error) {
      return { records: [], available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
}
