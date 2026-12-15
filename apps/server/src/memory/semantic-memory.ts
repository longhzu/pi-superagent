import type {
  MemoryPortDecision,
  SemanticMemoryDeleteResult,
  SemanticMemoryHealth,
  SemanticMemoryRecord,
  SemanticMemoryRetainInput,
} from "@superagent/contracts";
/**
 * The MemoryPort boundary of M4-C: a semantic provider sits behind this interface, and the SuperAgent
 * keeps sole authority over ACLs, Chain-of-Recall and task state. No concrete provider is shipped here,
 * because the routes of the donor service must be taken from vectorize-io/hindsight@535eb6d7 rather than
 * written from memory; until that source is available the only implementation is the unavailable one, so
 * the degradation path is real rather than hypothetical.
 */
export interface SemanticMemoryPort {
  readonly provider: string;
  health(): Promise<SemanticMemoryHealth>;
  retain(input: SemanticMemoryRetainInput): Promise<SemanticMemoryRecord | null>;
  recall(scope: { projectId: string; query: string; limit?: number }): Promise<SemanticMemoryRecord[]>;
  remove(externalId: string): Promise<SemanticMemoryDeleteResult>;
}

/**
 * Fails closed and says so. Retain and recall return nothing rather than inventing content, and a
 * deletion request is reported as unverified because there is no provider to confirm it against.
 */
export class UnavailableSemanticMemoryPort implements SemanticMemoryPort {
  readonly provider = "none";

  constructor(private readonly reason = "No semantic memory provider is configured.") {}

  async health(): Promise<SemanticMemoryHealth> {
    return { provider: this.provider, available: false, reason: this.reason, observedAt: new Date().toISOString() };
  }

  // Signatures match the port, and the arguments are deliberately unused: nothing is stored and nothing
  // is returned while there is no provider to answer for it.
  async retain(_input: SemanticMemoryRetainInput): Promise<null> { return null; }
  async recall(_scope: { projectId: string; query: string; limit?: number }): Promise<SemanticMemoryRecord[]> { return []; }

  async remove(externalId: string): Promise<SemanticMemoryDeleteResult> {
    return {
      requestedId: externalId,
      verified: false,
      evidence: { reason: this.reason },
      requestedAt: new Date().toISOString(),
    };
  }
}

export interface MemoryFacadeInput {
  /** True when the work item cannot be completed safely without semantic recall. */
  requiresSemanticMemory: boolean;
  /** Approved and running work must keep going when the provider is merely unavailable. */
  hasApprovedWork: boolean;
}

/**
 * Combines the structured port with a semantic provider and states the degradation rule explicitly, so
 * a caller cannot accidentally treat "provider down" as "no memory exists".
 */
export class MemoryFacade {
  constructor(
    private readonly semantic: SemanticMemoryPort,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async health(): Promise<SemanticMemoryHealth> { return this.semantic.health(); }

  /**
   * Structured recall is always available, so approved work continues with it. A new autonomous task
   * that needs semantic memory is paused instead of running on a memory layer that is not there, and
   * never on a substitute the provider did not actually return.
   */
  async admit(input: MemoryFacadeInput): Promise<MemoryPortDecision> {
    const health = await this.semantic.health();
    if (health.available) return { proceed: true, reason: `Semantic provider ${health.provider} is available.` };
    if (input.requiresSemanticMemory) {
      return {
        proceed: false,
        pause: true,
        reason: `Semantic memory is unavailable (${health.reason}); a task that requires it is paused rather than run without it.`,
      };
    }
    return {
      proceed: true,
      reason: input.hasApprovedWork
        ? "Structured Chain-of-Recall continues approved work while the semantic provider is unavailable."
        : "Structured Chain-of-Recall alone is sufficient for this task.",
    };
  }

  /** Recall merges providers only when one actually answers; an empty result is reported as empty. */
  async recallSemantic(scope: { projectId: string; query: string; limit?: number }): Promise<{
    records: SemanticMemoryRecord[];
    available: boolean;
    reason: string | null;
  }> {
    const health = await this.semantic.health();
    if (!health.available) return { records: [], available: false, reason: health.reason };
    try {
      const records = await this.semantic.recall(scope);
      return { records, available: true, reason: null };
    } catch (error) {
      return { records: [], available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Best-effort retain. The provider's own contract already refuses to report a write it cannot read
   * back, so a null record here means "not stored", never "probably stored". Failure never throws at the
   * caller: a delivery that passed every gate must not be failed by an optional memory write.
   */
  async retain(input: SemanticMemoryRetainInput): Promise<{
    record: SemanticMemoryRecord | null;
    available: boolean;
    reason: string | null;
  }> {
    const health = await this.semantic.health();
    if (!health.available) return { record: null, available: false, reason: health.reason };
    try {
      const record = await this.semantic.retain(input);
      return {
        record,
        available: true,
        reason: record === null ? "The provider did not confirm the write by reading it back." : null,
      };
    } catch (error) {
      return { record: null, available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
}
