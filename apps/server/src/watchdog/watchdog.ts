import type { Incident, WatchdogReport, WatchdogSignal } from "@superagent/contracts";
import { canonicalJson, sha256 } from "@superagent/contracts";
import type { Store } from "../store/store.js";
import type { StructuredMemoryPort } from "../memory/memory-service.js";

export interface WatchdogOptions {
  staleMs?: number;
  excessiveWaitMs?: number;
  loopThreshold?: number;
}

export class Watchdog {
  constructor(
    private readonly store: Store,
    private readonly memoryPort: StructuredMemoryPort,
    private readonly options: WatchdogOptions = {},
  ) {}

  private digest(value: unknown): string { return sha256(canonicalJson(value)); }
  private ageMs(createdAt: string, now: number): number {
    const at = Date.parse(createdAt);
    return Number.isFinite(at) ? Math.max(0, now - at) : 0;
  }

  private detectSignals(now: number): Array<WatchdogSignal & { ticketId: string }> {
    const staleMs = this.options.staleMs ?? 600_000;
    const excessiveWaitMs = this.options.excessiveWaitMs ?? 1_800_000;
    const loopThreshold = this.options.loopThreshold ?? 3;
    const signals: Array<WatchdogSignal & { ticketId: string }> = [];

    for (const ticketId of this.store.listActiveTicketIds()) {
      const task = this.store.getTask(ticketId);
      const assignment = this.store.getActiveAssignment(ticketId);
      const repairs = this.store.listRepairAttempts(ticketId);
      const pending = this.store.listPendingActions(ticketId).filter((x) => x.state === "PENDING");

      const loops = new Map<string, typeof repairs>();
      for (const repair of repairs) {
        const key = `${repair.failureSignature}:${repair.progressDigest}`;
        loops.set(key, [...(loops.get(key) ?? []), repair]);
      }
      for (const [key, attempts] of loops) {
        if (attempts.length >= loopThreshold) {
          const latest = attempts.at(-1)!;
          signals.push({ ticketId, kind: "LOOP", severity: "high", summary: `Repeated repair signature without progress: ${key.slice(0, 120)}`, evidence: {
            taskState: task.state, assignmentId: assignment?.id ?? null, attempts: attempts.map((x) => ({ round: x.round, finalHead: x.finalHead, progressDigest: x.progressDigest })),
            latestRepairId: latest.id,
          } });
        }
      }

      const heads = repairs.map((x) => x.finalHead);
      if (heads.length >= loopThreshold && new Set(heads).size === 1) {
        signals.push({ ticketId, kind: "DRIFT", severity: "medium", summary: `Repeated repair rounds left the candidate HEAD unchanged at ${heads[0]}`, evidence: {
          taskState: task.state, assignmentId: assignment?.id ?? null, finalHead: heads[0], repairCount: heads.length,
        } });
      }

      if (assignment?.state === "RUNNING" && this.ageMs(assignment.updatedAt, now) >= staleMs) {
        signals.push({ ticketId, kind: "STALL", severity: "high", summary: `Running Assignment has not progressed for ${Math.floor(this.ageMs(assignment.updatedAt, now) / 1000)}s`, evidence: {
          taskState: task.state, assignmentId: assignment.id, workerSlot: assignment.workerSlot, updatedAt: assignment.updatedAt,
        } });
      }
      for (const action of pending) {
        const age = this.ageMs(action.createdAt, now);
        if (age >= excessiveWaitMs) {
          signals.push({ ticketId, kind: "EXCESSIVE_WAIT", severity: "medium", summary: `Pending ${action.toolName} action has waited ${Math.floor(age / 1000)}s`, evidence: {
            taskState: task.state, actionId: action.id, approvalHash: action.approvalHash, createdAt: action.createdAt,
          } });
        }
      }
    }
    return signals;
  }

  observe(now = new Date().toISOString()): WatchdogReport {
    const nowMs = Date.parse(now);
    const signals = this.detectSignals(Number.isFinite(nowMs) ? nowMs : Date.now());
    const incidents: Incident[] = [];
    for (const signal of signals) {
      const snapshotDigest = this.digest({ ticketId: signal.ticketId, kind: signal.kind, evidence: signal.evidence });
      let evidenceRefId: string | null = null;
      try { evidenceRefId = this.memoryPort.indexTicket(signal.ticketId, `Watchdog ${signal.kind} snapshot`)?.id ?? null; } catch { /* Incident remains explainable. */ }
      const paused = this.store.pauseTaskForWatchdog(signal.ticketId);
      incidents.push(this.store.createIncident({
        ticketId: signal.ticketId, kind: signal.kind, severity: signal.severity, summary: signal.summary,
        evidenceRefId, safePaused: paused, snapshotDigest,
      }));
    }
    return {
      schemaVersion: "0.1", observedAt: now, snapshotDigest: this.digest(signals), signals, incidents,
      recommendations: signals.length ? ["Inspect each incident's Chain-of-Recall before an administrator resumes or cancels the Ticket."] : [],
    };
  }
}
