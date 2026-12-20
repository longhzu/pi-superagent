// P1-019: idempotent dispatch, merging and per-channel receipts (03-ATOMIC-TASKS.md P1-019).
// P1 connects the Panel and configured stub channels only; no real email or webhook. A failed
// channel never overwrites another's receipt, and FAILED stays visible and retryable.

import { randomUUID } from "node:crypto";
import type { NotificationChannel } from "@superagent/contracts";
import type { Store } from "../store/store.js";

/** A channel adapter delivers one message. It returns true on success, false on failure. */
export type ChannelAdapter = (message: { id: string; recipient: string; channel: string; factId: string; kind: string }) => Promise<boolean>;

export interface DispatchResult {
  dispatched: number;
  sent: number;
  failed: number;
  /** Per-message outcome, so one channel's failure never hides another's receipt. */
  receipts: Array<{ id: string; channel: string; state: "SENT" | "FAILED" }>;
}

/**
 * Dispatch every queued outbox message idempotently. A message already SENT is skipped, so
 * dispatching the same message twice delivers once. Each message keeps its own receipt.
 */
export async function dispatchOutbox(
  store: Store,
  adapters: Partial<Record<NotificationChannel, ChannelAdapter>>,
  options: { owner?: string; now?: Date; leaseMs?: number; limit?: number } = {},
): Promise<DispatchResult> {
  const owner = options.owner ?? `dispatcher-${randomUUID()}`;
  const queued = store.claimNotificationOutbox({
    owner,
    ...(options.now ? { now: options.now } : {}),
    ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
  const receipts: DispatchResult["receipts"] = [];
  let sent = 0;
  let failed = 0;
  for (const message of queued) {
    const adapter = adapters[message.channel as NotificationChannel];
    let ok = false;
    if (adapter) {
      try { ok = await adapter({ id: message.id, recipient: message.recipient, channel: message.channel, factId: message.factId, kind: message.kind }); }
      catch { ok = false; }
    } else {
      // No adapter for this channel: the message stays QUEUED, never silently dropped.
      store.releaseNotificationOutbox(message.id, owner);
      receipts.push({ id: message.id, channel: message.channel, state: "FAILED" });
      failed += 1;
      continue;
    }
    const state = ok ? "SENT" : "FAILED";
    const completed = store.completeNotificationOutbox(message.id, owner, state);
    if (!completed) {
      // The lease changed underneath this dispatcher. The adapter may have run, so this result
      // is ambiguous and must never be reported as a confirmed success.
      receipts.push({ id: message.id, channel: message.channel, state: "FAILED" });
      failed += 1;
      continue;
    }
    if (ok) sent += 1; else failed += 1;
    receipts.push({ id: message.id, channel: message.channel, state });
  }
  return { dispatched: queued.length, sent, failed, receipts };
}

/** Re-queue FAILED messages so they are visible and retryable; a retry never duplicates intent. */
export function retryFailedNotifications(store: Store): number {
  return store.requeueFailedNotifications();
}
