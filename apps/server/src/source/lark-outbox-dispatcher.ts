import { createHash } from "node:crypto";
import { canonicalJson, type OutboxMessage, type OutboxTarget } from "@superagent/contracts";
import { z } from "zod";
import type { Store } from "../store/store.js";
import { feishuSourcesOf, type ExternalSourcesConfig, type LarkSourceConfig } from "./external-source-config.js";
import { LARK_MESSAGE_ID, LarkHttpError, type LarkMessage, type LarkTransport } from "./lark-client.js";

// Feishu Outbox dispatch (M3.2 / TA2.2). Same state discipline as the GitHub dispatcher: nothing is sent
// without an exact approval, an ambiguous outcome becomes UNKNOWN and is reconciled against the remote
// before any retry, and a settled message is never re-sent.
const replyPayloadSchema = z.object({
  text: z.string().min(1).max(30_000),
  replyToMessageId: z.string().regex(LARK_MESSAGE_ID).optional(),
}).strict();

export type LarkOutboxDispatchStatus = "SUCCEEDED" | "FAILED" | "UNKNOWN" | "ALREADY_SETTLED";

export interface LarkOutboxDispatchResult {
  status: LarkOutboxDispatchStatus;
  message: OutboxMessage;
  reason?: string;
}

interface PreparedLarkAction {
  config: LarkSourceConfig;
  message: OutboxMessage;
  target: OutboxTarget;
  payload: z.infer<typeof replyPayloadSchema>;
  chatId: string;
  /** Stable across retries so Feishu's own uuid de-duplication collapses replays into one message. */
  uuid: string;
}

class LarkDispatchFailure extends Error {
  constructor(message: string, readonly safeToFail: boolean) {
    super(message);
    this.name = "LarkDispatchFailure";
  }
}

export class LarkOutboxDispatcher {
  constructor(
    private readonly store: Store,
    private readonly externalSources: ExternalSourcesConfig,
    private readonly transport: LarkTransport,
    private readonly options: { now?: () => Date } = {},
  ) {}

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  async dispatch(id: string): Promise<LarkOutboxDispatchResult> {
    const initial = this.store.getOutboxMessage(id);
    if (initial.state === "SUCCEEDED" || initial.state === "FAILED" || initial.state === "CANCELLED") {
      return { status: "ALREADY_SETTLED", message: initial };
    }
    if (initial.state === "UNKNOWN") return this.reconcile(id);

    if (initial.state === "DISPATCHED") {
      const reason = "ControlPlane recovered a DISPATCHED Feishu action without a settled receipt; checking the chat before any retry.";
      const unknown = this.store.markOutboxUnknown(initial.id, reason);
      try {
        return await this.reconcileUnknown(unknown, this.prepare(unknown), reason);
      } catch (error) {
        return { status: "UNKNOWN", message: unknown, reason: this.safe(error) };
      }
    }

    const action = this.prepare(initial);
    const approvalHash = initial.approvalHash;
    if (!approvalHash) throw new Error("Feishu Outbox dispatch requires an exact approval.");
    const dispatched = this.store.beginOutboxDispatch(id, approvalHash);

    try {
      const messageId = action.payload.replyToMessageId
        ? await this.transport.replyMessage(action.payload.replyToMessageId, textContent(action.payload.text), action.uuid)
        : await this.transport.sendToChat(action.chatId, textContent(action.payload.text), action.uuid);
      return {
        status: "SUCCEEDED",
        message: this.store.completeOutboxMessage(dispatched.id, this.receipt(action, messageId, {})),
      };
    } catch (error) {
      const reason = this.safe(error);
      if (error instanceof LarkDispatchFailure && error.safeToFail) {
        return { status: "FAILED", message: this.store.failOutboxMessage(dispatched.id, reason), reason };
      }
      // The request may have landed even though the response was lost, so the message must not be retried
      // blind; UNKNOWN plus reconciliation is the only safe state.
      const unknown = this.store.markOutboxUnknown(dispatched.id, reason);
      return this.reconcileUnknown(unknown, action, reason);
    }
  }

  async reconcile(id: string): Promise<LarkOutboxDispatchResult> {
    const message = this.store.getOutboxMessage(id);
    if (message.state !== "UNKNOWN") {
      const settled = message.state === "SUCCEEDED" || message.state === "FAILED" || message.state === "CANCELLED";
      return {
        status: settled ? "ALREADY_SETTLED" : "UNKNOWN",
        message,
        ...(settled ? {} : { reason: "Only an UNKNOWN Feishu Outbox message can be reconciled." }),
      };
    }
    return this.reconcileUnknown(message, this.prepare(message));
  }

  private prepare(message: OutboxMessage): PreparedLarkAction {
    if (!this.externalSources.enabled) throw new Error("External Sources are disabled; Feishu Outbox dispatch is unavailable.");
    if (!this.store.getFeatureFlags().externalSources) throw new Error("External Sources Feature Flag is disabled.");
    if (message.target.sourceKind !== "feishu") throw new Error("This dispatcher only accepts Feishu Outbox targets.");
    if (message.target.kind !== "feishu_message") throw new Error("Feishu Outbox target kind must be feishu_message.");
    if (message.actionKind !== "feishu.message.reply") {
      throw new Error("Feishu Outbox action requires actionKind feishu.message.reply.");
    }
    const config = feishuSourcesOf(this.externalSources).find((source) =>
      source.instanceId === message.target.sourceInstanceId);
    if (!config) throw new Error("The Feishu Outbox target is not a configured Source instance.");

    const match = /^(chat|thread):(oc_[A-Za-z0-9_-]+|omt?_[A-Za-z0-9_-]+)$/.exec(message.target.locator);
    if (!match) throw new Error("Feishu Outbox locator must be chat:oc_* or thread:omt_*.");
    const chatId = message.target.locator.replace(/^(chat|thread):/, "");
    const scopeChat = match[1] === "chat" ? chatId : null;
    // Donor rule (feishu.ts channel.allowed): a reply goes only to a chat the Source still listens to.
    if (scopeChat && !config.chatIds.includes(scopeChat)) {
      throw new LarkDispatchFailure(`Feishu chat ${scopeChat} is outside the configured listen scope.`, true);
    }
    if (!scopeChat && !config.chatIds.includes(chatId) && !config.chatIds.includes(threadChatHint(message))) {
      throw new LarkDispatchFailure("Feishu thread target cannot be resolved to a listened chat.", true);
    }
    return {
      config,
      message,
      target: message.target,
      payload: replyPayloadSchema.parse(message.payload),
      chatId,
      uuid: dispatchUuid(message),
    };
  }

  private async reconcileUnknown(
    message: OutboxMessage,
    action: PreparedLarkAction,
    reason?: string,
  ): Promise<LarkOutboxDispatchResult> {
    const found = await this.findRemoteMessage(action);
    try {
      if (found) {
        return {
          status: "SUCCEEDED",
          // An UNKNOWN message is settled through reconciliation, never through completeOutboxMessage,
          // which the store restricts to the DISPATCHED state.
          message: this.store.reconcileOutboxMessage({
            id: message.id,
            found: true,
            receipt: this.receipt(action, found.message_id, { reconciled: true }),
          }),
        };
      }
      const unresolved = `${reason ?? "Dispatch outcome was ambiguous"} and no matching message exists in the target chat; a human must confirm before any retry.`;
      return {
        status: "UNKNOWN",
        message: this.store.reconcileOutboxMessage({ id: message.id, found: null, reason: unresolved }),
        reason: unresolved,
      };
    } catch (error) {
      const failed = `Feishu reconciliation failed: ${this.safe(error)}`;
      return {
        status: "UNKNOWN",
        message: this.store.reconcileOutboxMessage({ id: message.id, found: null, reason: failed }),
        reason: failed,
      };
    }
  }

  /** The store binds a receipt to the approved payload and target digests, so both are echoed here. */
  private receipt(action: PreparedLarkAction, externalId: string, extra: Record<string, unknown>): Record<string, unknown> {
    return {
      externalId,
      provider: "feishu",
      chatId: action.chatId,
      uuid: action.uuid,
      actionKind: action.message.actionKind,
      payloadDigest: action.message.payloadDigest,
      targetDigest: action.message.targetDigest,
      reconciliationKey: action.message.reconciliationKey,
      verifiedAt: this.now(),
      ...extra,
    };
  }

  /**
   * Feishu offers no lookup by uuid, so reconciliation reads the target chat back and matches the exact
   * canonical payload digest this action would have produced. Absent means absent; an unreadable page never
   * counts as proof, and never authorises a resend either.
   */
  private async findRemoteMessage(action: PreparedLarkAction): Promise<LarkMessage | null> {
    const wanted = payloadDigest(action.payload.text);
    let pageToken: string | null = null;
    for (let pages = 0; pages < action.config.maxPages; pages += 1) {
      let result;
      try {
        result = await this.transport.listChatMessages(action.chatId, { pageSize: action.config.perPage, pageToken });
      } catch (error) {
        if (error instanceof LarkHttpError && error.kind === "access") return null;
        throw error;
      }
      for (const item of result.items) {
        if (item.deleted === true) continue;
        if (extractText(item) === action.payload.text) return item;
        if (digestOf(item) === wanted) return item;
      }
      if (!result.hasMore || result.pageToken === null || result.pageToken === pageToken) return null;
      pageToken = result.pageToken;
    }
    return null;
  }

  private safe(error: unknown): string {
    if (error instanceof LarkHttpError) return `Feishu ${error.kind} (HTTP ${error.status ?? "none"}, code ${error.code ?? "none"}): ${error.message}`;
    return error instanceof Error ? error.message : String(error);
  }
}

function textContent(text: string): string {
  return JSON.stringify({ text });
}

function extractText(message: LarkMessage): string | null {
  const raw = message.body?.content;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return typeof parsed.text === "string" ? parsed.text : null;
  } catch {
    return null;
  }
}

function digestOf(message: LarkMessage): string {
  return createHash("sha256").update(canonicalJson(message.body?.content ?? "")).digest("hex");
}

function payloadDigest(text: string): string {
  return createHash("sha256").update(canonicalJson(textContent(text))).digest("hex");
}

/** Derived, never random: two dispatch attempts of the same approved action must carry the same uuid. */
function dispatchUuid(message: OutboxMessage): string {
  return `psa-${createHash("sha256").update(canonicalJson({
    id: message.id,
    payloadDigest: message.payloadDigest,
    targetDigest: message.targetDigest,
  })).digest("hex").slice(0, 32)}`;
}

function threadChatHint(message: OutboxMessage): string {
  // A thread target still belongs to one chat; the event's own metadata records which, and the scope check
  // above uses it rather than guessing an identifier.
  const hint = message.target.externalThreadKey.split(":")[1] ?? "";
  return hint.startsWith("oc_") ? hint : "";
}
