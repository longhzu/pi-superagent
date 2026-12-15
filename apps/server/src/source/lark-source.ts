import type { SourceCursor, SourceInboxEvent } from "@superagent/contracts";
import type { Store } from "../store/store.js";
import type { LarkSourceConfig } from "./external-source-config.js";
import { LarkClient, LarkHttpError, type LarkMessage, type LarkTransport } from "./lark-client.js";
import { larkTime, normalizeLarkMessage } from "./lark-normalizer.js";
import type { SourceDecisionBatchResult, SourceDecisionProcessor } from "./source-decision-processor.js";

// The Feishu counterpart of GitHubSource (M3.2 / TA2.1). Same guarantees: a per-stream cursor that only
// advances over fully read pages, deduplication enforced by the store's unique key, and a decision
// processor that is untouched unless the mode allows it.
export interface LarkSourcePollSummary {
  sourceInstanceId: string;
  status: "ok" | "partial" | "failed";
  received: number;
  duplicate: number;
  skipped: number;
  observed: number;
  acted: number;
  createdTickets: number;
  createdFollowUpTickets: number;
  deliveredFollowUps: number;
  errors: Array<{ stream: string; kind: string; message: string; retryAt: string | null }>;
  completedAt: string;
}

interface Accumulator {
  received: number;
  duplicate: number;
  skipped: number;
  errors: LarkSourcePollSummary["errors"];
}

export class LarkSource {
  constructor(
    private readonly store: Store,
    private readonly config: LarkSourceConfig,
    private readonly transport: LarkTransport,
    private readonly now: () => Date = () => new Date(),
    private readonly decisionProcessor: SourceDecisionProcessor | null = null,
  ) {}

  static fromConfig(
    store: Store,
    config: LarkSourceConfig,
    env: NodeJS.ProcessEnv = process.env,
    decisionProcessor: SourceDecisionProcessor | null = null,
  ): LarkSource {
    const appId = env[config.appIdEnv];
    const appSecret = env[config.appSecretEnv];
    if (!appId) throw new Error(`Feishu Source ${config.instanceId} requires credential environment ${config.appIdEnv}.`);
    if (!appSecret) throw new Error(`Feishu Source ${config.instanceId} requires credential environment ${config.appSecretEnv}.`);
    return new LarkSource(store, config, new LarkClient({
      appId,
      appSecret,
      apiBaseUrl: config.apiBaseUrl,
    }), () => new Date(), decisionProcessor);
  }

  async poll(): Promise<LarkSourcePollSummary> {
    const accumulator: Accumulator = { received: 0, duplicate: 0, skipped: 0, errors: [] };
    for (const chatId of this.config.chatIds) {
      try {
        await this.pollChat(chatId, accumulator);
      } catch (error) {
        this.recordError(accumulator, `chat:${chatId}`, error);
      }
    }

    let decisions: SourceDecisionBatchResult | null = null;
    if (this.decisionProcessor) {
      try {
        decisions = await this.decisionProcessor.processPending("feishu", this.config.instanceId);
      } catch (error) {
        this.recordError(accumulator, "decision", error);
      }
    }

    return {
      sourceInstanceId: this.config.instanceId,
      status: accumulator.errors.length > 0
        ? (accumulator.received > 0 || accumulator.duplicate > 0 ? "partial" : "failed")
        : "ok",
      received: accumulator.received,
      duplicate: accumulator.duplicate,
      skipped: accumulator.skipped,
      observed: decisions?.observed ?? 0,
      acted: decisions?.acted ?? 0,
      createdTickets: decisions?.createdTickets ?? 0,
      createdFollowUpTickets: decisions?.createdFollowUpTickets ?? 0,
      deliveredFollowUps: decisions?.deliveredFollowUps ?? 0,
      errors: accumulator.errors,
      completedAt: this.now().toISOString(),
    };
  }

  private async pollChat(chatId: string, accumulator: Accumulator): Promise<void> {
    const stream = `chat:${chatId}`;
    const state = this.streamState(stream);
    const pageToken: string | null = null;
    let cursor: string | null = pageToken;
    let pages = 0;
    let newest = state.since;
    const seenMessages: LarkMessage[] = [];

    do {
      const result = await this.transport.listChatMessages(chatId, {
        ...(state.since ? { startTimeSeconds: String(Math.floor(Date.parse(state.since) / 1_000)) } : {}),
        sortOrder: "ByCreateTimeAsc",
        pageSize: this.config.perPage,
        pageToken: cursor,
      });
      pages += 1;
      seenMessages.push(...result.items);
      for (const message of result.items) {
        const event = this.toEvent(message);
        if (event === null) {
          accumulator.skipped += 1;
          continue;
        }
        const ingest = this.store.ingestSourceInboxEvent(event);
        if (ingest.duplicate) accumulator.duplicate += 1;
        else accumulator.received += 1;
      }
      // A cursor may only move past a message whose event was fully handled in this pass.
      for (const message of result.items) {
        const at = safeTime(message.update_time ?? message.create_time);
        if (at !== null && (newest === null || Date.parse(at) > Date.parse(newest))) newest = at;
      }
      cursor = result.hasMore ? result.pageToken : null;
    } while (cursor !== null && pages < this.config.maxPages);

    if (cursor !== null && pages >= this.config.maxPages) {
      // More pages exist than the budget allows: keep the previous cursor rather than pretend the
      // unread tail was seen, so the next poll resumes instead of losing events.
      this.recordError(accumulator, stream, new LarkHttpError(
        "protocol",
        `Feishu ${stream} reached maxPages with more pages remaining; the cursor was not advanced.`,
        null,
        null,
        null,
      ));
      return;
    }

    this.commitCursor(stream, newest);
  }

  private toEvent(message: LarkMessage): SourceInboxEvent | null {
    return normalizeLarkMessage(message, {
      instanceId: this.config.instanceId,
      receivedAt: this.now().toISOString(),
      botOpenId: this.config.botOpenId ?? null,
      botAppId: this.config.instanceId,
    });
  }

  private streamState(stream: string): { since: string | null } {
    const cursor = this.store.listSourceCursors("feishu", this.config.instanceId)
      .find((candidate) => candidate.stream === stream);
    if (cursor) {
      const since = typeof cursor.cursor.since === "string" ? cursor.cursor.since : null;
      return { since };
    }
    return {
      since: new Date(this.now().getTime() - this.config.initialLookbackMinutes * 60_000).toISOString(),
    };
  }

  private commitCursor(stream: string, since: string | null): void {
    const cursor: SourceCursor = {
      sourceKind: "feishu",
      sourceInstanceId: this.config.instanceId,
      stream,
      cursor: { ...(since ? { since } : {}) },
      updatedAt: this.now().toISOString(),
    };
    this.store.setSourceCursor(cursor);
  }

  private recordError(accumulator: Accumulator, stream: string, error: unknown): void {
    const larkError = error instanceof LarkHttpError ? error : null;
    accumulator.errors.push({
      stream,
      kind: larkError?.kind ?? "protocol",
      message: error instanceof Error ? error.message : String(error),
      retryAt: larkError?.retryAt ?? null,
    });
  }
}

function safeTime(value: string | undefined): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    return larkTime(value);
  } catch {
    return null;
  }
}
