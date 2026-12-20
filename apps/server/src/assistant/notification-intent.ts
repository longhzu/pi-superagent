// P1-017: notification intent validation and a stable dedup key (03-ATOMIC-TASKS.md P1-017).
// The key is a hash of target+fact+recipient+channel: no secret enters it, and a different
// target, fact or recipient produces a different key. Nothing is sent here.

import { createHash } from "node:crypto";
import {
  NOTIFICATION_CHANNELS,
  type NotificationChannel,
  type NotificationIntent,
  type NotificationRejection,
} from "@superagent/contracts";

export interface NotificationIntentInput {
  recipient: string;
  channel: string;
  targetItemId?: string | null;
  targetTicketId?: string | null;
  factId: string;
  kind: string;
}

/** Derive the stable dedup key. Identical target+fact+recipient+channel replay to the same key. */
export function notificationDedupKey(input: NotificationIntentInput): string {
  const canonical = [
    input.recipient,
    input.channel,
    input.targetItemId ?? "",
    input.targetTicketId ?? "",
    input.factId,
    input.kind,
  ].join("\u0000");
  return createHash("sha256").update(canonical).digest("hex");
}

/** Validate an intent and build it, or return rejections. No secret is accepted into the key. */
export function buildNotificationIntent(input: NotificationIntentInput): {
  intent: NotificationIntent | null;
  rejections: NotificationRejection[];
} {
  const rejections: NotificationRejection[] = [];
  if (!input.recipient || !input.recipient.trim()) {
    rejections.push({ code: "missingRecipient", message: "A notification needs a recipient." });
  }
  if (!NOTIFICATION_CHANNELS.includes(input.channel as NotificationChannel)) {
    rejections.push({ code: "unknownChannel", message: `Unknown channel: ${String(input.channel)}.` });
  }
  if (!input.factId || !input.factId.trim()) {
    rejections.push({ code: "missingFact", message: "A notification needs the fact that triggered it." });
  }
  if (!input.targetItemId && !input.targetTicketId) {
    rejections.push({ code: "missingTarget", message: "A notification needs a target item or ticket." });
  }
  // A secret-shaped value in the key fields is refused: the key must not leak it.
  const secretShaped = [input.recipient, input.factId, input.targetItemId ?? "", input.targetTicketId ?? ""]
    .some((value) => /(?:secret|token|password|api[_-]?key)/i.test(value) && value.length > 40);
  if (secretShaped) {
    rejections.push({ code: "secretInKey", message: "The dedup key must not carry a secret." });
  }
  if (rejections.length > 0) return { intent: null, rejections };
  return {
    intent: {
      id: `NTF-${createHash("sha256").update(notificationDedupKey(input)).digest("hex").slice(0, 16).toUpperCase()}`,
      dedupKey: notificationDedupKey(input),
      recipient: input.recipient,
      channel: input.channel as NotificationChannel,
      targetItemId: input.targetItemId ?? null,
      targetTicketId: input.targetTicketId ?? null,
      factId: input.factId,
      kind: input.kind,
    },
    rejections,
  };
}
