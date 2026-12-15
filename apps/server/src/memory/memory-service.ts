import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type {
  ChainValidation, CompactionPlan, MemoryChainStep, MemoryCompaction, MemoryObjectType, MemoryRef, RecallItem,
} from "@superagent/contracts";
import { canonicalJson, sha256 } from "@superagent/contracts";
import type { Store } from "../store/store.js";

const MEMORY_EVENT_TYPES = new Set<string>([
  "source_received", "approved", "contract_canonicalized", "worker_started", "pending_action",
  "candidate_commit", "checkrun_completed", "review_started", "review_completed", "delivered",
]);
const DIGEST = /^[a-f0-9]{64}$/;

export interface EvidenceVerification {
  valid: boolean;
  brokenAtSequence: number | null;
  reason: string | null;
}

function canonicalTicketDigest(input: {
  id: string; projectId: string; sourceEventId: string; baseCommit: string | null;
  contractHash: string | null; approvalHash: string | null;
}): string {
  return sha256(canonicalJson(input));
}

export class StructuredMemoryPort {
  constructor(
    private readonly store: Store,
    private readonly allowedRoots: readonly string[] = [],
  ) {}

  private digestValue(value: unknown): string {
    return sha256(canonicalJson(value));
  }

  private validateRawFile(absolutePath: string, expectedSha256: string): EvidenceVerification {
    if (!DIGEST.test(expectedSha256)) return { valid: false, brokenAtSequence: null, reason: "RAW_SHA_INVALID" };
    if (!existsSync(absolutePath)) return { valid: false, brokenAtSequence: null, reason: "RAW_OBJECT_MISSING" };
    try {
      const resolved = realpathSync.native(absolutePath);
      if (this.allowedRoots.length > 0) {
        const allowed = this.allowedRoots.map((root) => realpathSync.native(root));
        if (!allowed.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) {
          return { valid: false, brokenAtSequence: null, reason: "RAW_OBJECT_PATH_OUTSIDE_ALLOWED_ROOT" };
        }
      }
      const actual = createHash("sha256").update(readFileSync(resolved)).digest("hex");
      return actual === expectedSha256
        ? { valid: true, brokenAtSequence: null, reason: null }
        : { valid: false, brokenAtSequence: null, reason: "RAW_OBJECT_HASH_MISMATCH" };
    } catch {
      return { valid: false, brokenAtSequence: null, reason: "RAW_OBJECT_UNREADABLE" };
    }
  }

  validateChain(ref: MemoryRef, brokenAtSequence: number | null = null): ChainValidation {
    if (brokenAtSequence !== null) return { refId: ref.id, valid: false, brokenAtSequence, reason: "CHAIN_SEQUENCE_BROKEN" };
    // The stored object digest commits the ref to one exact chain, so verification has to re-derive it.
    // Without this a reordered or truncated chain under an unchanged ref still passed every per-hop
    // hash check, which the S32 driver caught on 2026-11-26.
    if (sha256(canonicalJson(ref.chain)) !== ref.objectDigest) {
      return { refId: ref.id, valid: false, brokenAtSequence: 1, reason: "CHAIN_DIGEST_MISMATCH" };
    }
    for (const [index, step] of ref.chain.entries()) {
      const sequence = index + 1;
      if (step.sequence !== sequence || !DIGEST.test(step.digest)) {
        return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "CHAIN_STEP_INVALID" };
      }
      if (step.type === "ticket") {
        const task = this.store.getTask(step.id);
        if (task.id !== step.id || task.projectId !== ref.projectId) {
          return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "TICKET_SCOPE_MISMATCH" };
        }
        const digest = canonicalTicketDigest({
          id: task.id, projectId: task.projectId, sourceEventId: task.sourceEventId,
          baseCommit: task.baseCommit, contractHash: task.contractHash, approvalHash: task.approvalHash,
        });
        if (digest !== step.digest) return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "TICKET_HASH_MISMATCH" };
      } else if (step.type === "event") {
        const event = this.store.getEvent(ref.ticketId ?? step.id, Number(step.id));
        if (!event || event.ticketId !== ref.ticketId || this.digestValue(event) !== step.digest) {
          return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "EVENT_HASH_MISMATCH" };
        }
      } else if (step.type === "evidence") {
        const evidence = this.store.getEvidenceById(step.id);
        if (!evidence || evidence.ticketId !== ref.ticketId || !evidence.valid) {
          return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "EVIDENCE_MISSING_OR_INVALID" };
        }
        if (this.digestValue(evidence) !== step.digest) return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "EVIDENCE_HASH_MISMATCH" };
        const raw = this.validateRawFile(evidence.path, evidence.sha256);
        if (!raw.valid) return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: raw.reason ?? "RAW_OBJECT_INVALID" };
      } else if (step.type === "check_run") {
        const run = this.store.getCheckRunById(step.id);
        if (!run || run.ticketId !== ref.ticketId || this.digestValue(run) !== step.digest) {
          return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "CHECK_RUN_HASH_MISMATCH" };
        }
        const raw = this.validateRawFile(run.logPath, run.logSha256);
        if (!raw.valid) return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: raw.reason ?? "RAW_LOG_INVALID" };
      } else if (step.type === "review_report") {
        const report = this.store.getReviewReport(step.id);
        if (!report || report.ticketId !== ref.ticketId || this.digestValue(report) !== step.digest) {
          return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "REVIEWER_REPORT_HASH_MISMATCH" };
        }
      } else {
        return { refId: ref.id, valid: false, brokenAtSequence: sequence, reason: "CHAIN_STEP_TYPE_UNSUPPORTED" };
      }
    }
    return { refId: ref.id, valid: ref.chain.length > 0, brokenAtSequence: null, reason: null };
  }

  indexTicket(ticketId: string, summary: string): MemoryRef | null {
    const task = this.store.getTask(ticketId);
    const chain: MemoryChainStep[] = [{
      sequence: 1, type: "ticket", id: task.id,
      digest: canonicalTicketDigest({
        id: task.id, projectId: task.projectId, sourceEventId: task.sourceEventId,
        baseCommit: task.baseCommit, contractHash: task.contractHash, approvalHash: task.approvalHash,
      }),
    }];
    let sequence = 2;
    const add = (type: MemoryObjectType, id: string, value: unknown) => {
      chain.push({ sequence: sequence++, type, id, digest: this.digestValue(value) });
    };
    for (const event of this.store.listEvents(ticketId)) {
      if (MEMORY_EVENT_TYPES.has(event.type)) add("event", String(event.seq), event);
    }
    for (const run of this.store.listCheckRuns(ticketId)) add("check_run", run.id, run);
    for (const evidence of this.store.listEvidence(ticketId)) add("evidence", evidence.id, evidence);
    const report = this.store.getReviewReport(ticketId);
    if (report) add("review_report", ticketId, report);
    const thread = this.store.getThreadByTicket(ticketId);
    return this.store.createMemoryRef({
      projectId: task.projectId, ticketId, threadId: thread?.id ?? null, actor: "Administrator",
      dataCategory: "task", summary, chain,
    });
  }

  recall(scope: Parameters<Store["listMemoryRefs"]>[0]): RecallItem[] {
    return this.store.listMemoryRefs(scope).map((ref) => {
      const validation = this.validateChain(ref);
      const safeSummary = ref.summary.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 4000);
      return {
        ref, validation, trust: "UNTRUSTED_CONTEXT",
        content: validation.valid ? safeSummary : `Chain-of-Recall rejected: ${validation.reason ?? "INVALID"}`,
      };
    });
  }

  safePromptContext(items: RecallItem[]): string {
    return items.map((item) => JSON.stringify({
      trust: item.trust,
      usable: item.validation.valid,
      projectId: item.ref.projectId,
      ticketId: item.ref.ticketId,
      objectDigest: item.ref.objectDigest,
      summary: item.content,
    })).join("\n");
  }

  /**
   * Working memory for a Ticket: the newest valid compaction summary plus the events after its cursor.
   * The summary is never trusted input; if the Chain-of-Recall behind it cannot be verified the method
   * degrades to raw events instead of presenting an unverifiable summary as context (gates S31, S32).
   */
  workingMemory(ticketId: string): {
    cursor: number;
    compaction: MemoryCompaction | null;
    summaryUsable: boolean;
    rejectedReason: string | null;
    events: Array<{ seq: number; type: string; at: string }>;
    trust: "UNTRUSTED_CONTEXT";
  } {
    const compaction = this.store.listCompactions(ticketId)[0] ?? null;
    let summaryUsable = false;
    let rejectedReason: string | null = null;
    if (compaction) {
      // The stored digest is recomputed from the stored text: a row edited out of band must not pass.
      const digestMatches = sha256(canonicalJson(compaction.summary)) === compaction.summarySha256;
      let chainValid = true;
      let chainReason: string | null = null;
      if (compaction.sourceRefId) {
        const ref = this.store.getMemoryRef(compaction.sourceRefId);
        if (!ref) {
          chainValid = false;
          chainReason = "SOURCE_REF_MISSING";
        } else {
          const validation = this.validateChain(ref);
          chainValid = validation.valid;
          chainReason = validation.reason ?? null;
        }
      }
      if (!digestMatches) rejectedReason = "SUMMARY_DIGEST_MISMATCH";
      else if (!chainValid) rejectedReason = chainReason ?? "SOURCE_CHAIN_INVALID";
      summaryUsable = digestMatches && chainValid;
    }
    const cursor = this.store.compactionCursor(ticketId);
    const events = this.store.listEvents(ticketId)
      // cursor is the first uncovered sequence, so the boundary event belongs to working memory.
      .filter((event) => event.seq >= cursor)
      .map((event) => ({ seq: event.seq, type: event.type, at: event.createdAt }));
    return { cursor, compaction: summaryUsable ? compaction : null, summaryUsable, rejectedReason, events, trust: "UNTRUSTED_CONTEXT" };
  }

  /**
   * Summarises the covered range and accounts its tokens. The caller supplies the summary text; this
   * method never invents one, and it binds the record to an indexed Chain-of-Recall object so the
   * summary stays traceable to the raw events it replaced.
   */
  compact(input: {
    ticketId: string;
    summary: string;
    inputTokens: number;
    outputTokens: number;
    model: string;
    maxEvents?: number;
    attempt?: number;
  }): { plan: CompactionPlan; compaction: MemoryCompaction | null } {
    const plan = this.store.planCompaction(input.ticketId, input.maxEvents === undefined ? {} : { maxEvents: input.maxEvents });
    if (plan.eventCount === 0) return { plan, compaction: null };
    const covered = this.store.listEvents(input.ticketId)
      .filter((event) => event.seq > plan.fromCursor && event.seq <= plan.throughSeq);
    const chain: MemoryChainStep[] = covered.map((event, index) => ({
      sequence: index + 1,
      type: "event" as MemoryObjectType,
      id: String(event.seq),
      digest: this.digestValue(event),
    }));
    const ref = this.store.createMemoryRef({
      projectId: plan.projectId,
      ticketId: input.ticketId,
      threadId: this.store.getThreadByTicket(input.ticketId)?.id ?? null,
      actor: "Worker",
      dataCategory: "task",
      summary: `Compaction source ${plan.fromCursor}..${plan.throughSeq}`,
      chain,
    });
    const compaction = this.store.recordCompaction({
      ticketId: input.ticketId,
      summary: input.summary,
      sourceRefId: ref.id,
      fromCursor: plan.fromCursor,
      throughSeq: plan.throughSeq,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      model: input.model,
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    });
    return { plan, compaction };
  }
}
