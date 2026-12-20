// P1-017 shared DTOs: notification intent and stable dedup key (03-ATOMIC-TASKS.md P1-017).
// Transport contract only: no channel is connected, no secret enters the key.

/** The frozen channel vocabulary. P1 does not connect external channels. */
export const NOTIFICATION_CHANNELS = ["panel", "email", "webhook"] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** The stable lifecycle of a notification receipt. */
export const NOTIFICATION_RECEIPT_STATES = ["QUEUED", "SENT", "FAILED", "UNKNOWN"] as const;
export type NotificationReceiptState = (typeof NOTIFICATION_RECEIPT_STATES)[number];

/** A notification intent: one recipient, one fact, one target, one channel. */
export interface NotificationIntent {
  id: string;
  /** Stable dedup key: identical target+fact+recipient+channel replay to the same key. */
  dedupKey: string;
  recipient: string;
  channel: NotificationChannel;
  targetItemId: string | null;
  targetTicketId: string | null;
  /** The fact that triggered the notification; part of the dedup key. */
  factId: string;
  kind: string;
}

/** The per-intent receipt. A replay reuses the intent and does not create a second receipt. */
export interface NotificationReceipt {
  intentId: string;
  dedupKey: string;
  channel: NotificationChannel;
  state: NotificationReceiptState;
  at: string;
  note: string | null;
}

/** Validation failures for a notification intent. */
export interface NotificationRejection {
  code: "missingRecipient" | "unknownChannel" | "missingFact" | "missingTarget" | "secretInKey";
  message: string;
}
