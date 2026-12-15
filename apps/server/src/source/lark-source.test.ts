import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LarkHttpError, type LarkMessage, type LarkPage, type LarkTransport } from "./lark-client.js";
import type { LarkSourceConfig } from "./external-source-config.js";
import { LarkSource } from "./lark-source.js";
import type { SourceDecisionProcessor } from "./source-decision-processor.js";

const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

const config: LarkSourceConfig = {
  kind: "feishu",
  instanceId: "cli_testapp",
  appIdEnv: "PI_SUPERAGENT_FEISHU_APP_ID",
  appSecretEnv: "PI_SUPERAGENT_FEISHU_APP_SECRET",
  apiBaseUrl: "https://open.feishu.cn",
  chatIds: ["oc_group0001"],
  listen: "all",
  directMessages: false,
  pollIntervalMs: 60_000,
  initialLookbackMinutes: 1_440,
  perPage: 20,
  maxPages: 5,
};

class FakeTransport implements LarkTransport {
  pages: Array<LarkPage<LarkMessage>> = [];
  requests: Array<{ chatId: string; pageToken: string | null }> = [];
  failure: Error | null = null;

  async listChatMessages(chatId: string, options: { pageToken?: string | null } = {}): Promise<LarkPage<LarkMessage>> {
    this.requests.push({ chatId, pageToken: options.pageToken ?? null });
    if (this.failure) throw this.failure;
    const page = this.pages.shift();
    if (!page) return { items: [], hasMore: false, pageToken: null };
    return page;
  }

  async listThreadMessages(): Promise<LarkPage<LarkMessage>> {
    return { items: [], hasMore: false, pageToken: null };
  }

  async getMessage(): Promise<LarkMessage | null> { return null; }
  async replyMessage(): Promise<string> { return "om_reply"; }
  async sendToChat(): Promise<string> { return "om_reply"; }
}

function message(id: string, overrides: Partial<LarkMessage> = {}): LarkMessage {
  return {
    message_id: id,
    chat_id: "oc_group0001",
    msg_type: "text",
    create_time: "1730000000000",
    sender: { id: "ou_user0001", name: "Ada", sender_type: "user" },
    body: { content: JSON.stringify({ text: `work for ${id}` }) },
    ...overrides,
  };
}

function newStore(): Store {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "lark-source-")), "control.db"));
  stores.push(store);
  return store;
}

describe("LarkSource poll", () => {
  it("ingests a page exactly once and keeps a cursor for the next pass", async () => {
    const store = newStore();
    const transport = new FakeTransport();
    transport.pages = [{ items: [message("om_first0000000"), message("om_second0000000")], hasMore: false, pageToken: null }];
    const source = new LarkSource(store, config, transport, () => new Date("2026-11-26T02:00:00.000Z"));

    const summary = await source.poll();
    assert.equal(summary.status, "ok");
    assert.equal(summary.received, 2);
    assert.equal(store.listSourceInboxEvents({ sourceKind: "feishu", sourceInstanceId: "cli_testapp", limit: 50 }).length, 2);

    const cursors = store.listSourceCursors("feishu", "cli_testapp");
    assert.equal(cursors.length, 1);
    assert.equal(cursors[0]?.stream, "chat:oc_group0001");
    assert.equal(typeof cursors[0]?.cursor.since, "string");
  });

  it("counts a replayed page as duplicate instead of creating a second event", async () => {
    const store = newStore();
    const transport = new FakeTransport();
    const page = { items: [message("om_repeat000000")], hasMore: false, pageToken: null };
    transport.pages = [page, { ...page }];
    const source = new LarkSource(store, config, transport, () => new Date("2026-11-26T02:00:00.000Z"));
    await source.poll();
    const second = await source.poll();
    assert.equal(second.duplicate, 1);
    assert.equal(second.received, 0);
    assert.equal(store.listSourceInboxEvents({ sourceKind: "feishu", sourceInstanceId: "cli_testapp", limit: 50 }).length, 1);
  });

  it("skips the bot's own messages without failing the poll", async () => {
    const store = newStore();
    const transport = new FakeTransport();
    transport.pages = [{
      items: [
        message("om_user00000001"),
        message("om_bot0000000001", { sender: { id: "ou_bot", sender_type: "app" } }),
      ],
      hasMore: false,
      pageToken: null,
    }];
    const source = new LarkSource(store, { ...config, botOpenId: "ou_bot" }, transport);
    const summary = await source.poll();
    assert.equal(summary.received, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.status, "ok");
  });

  it("follows page_token until the last page and requests each one", async () => {
    const store = newStore();
    const transport = new FakeTransport();
    transport.pages = [
      { items: [message("om_page1one0000")], hasMore: true, pageToken: "token-two" },
      { items: [message("om_page2two0000")], hasMore: false, pageToken: null },
    ];
    const source = new LarkSource(store, config, transport);
    const summary = await source.poll();
    assert.equal(summary.received, 2);
    assert.deepEqual(transport.requests.map((request) => request.pageToken), [null, "token-two"]);
  });

  it("refuses to advance the cursor when the page budget is exhausted mid-history", async () => {
    const store = newStore();
    const transport = new FakeTransport();
    // Every page claims more data, so maxPages is reached with an unread tail.
    transport.pages = Array.from({ length: 5 }, (_unused, index) => ({
      items: [message(`om_exhaust${index}00000`.slice(0, 20))],
      hasMore: true,
      pageToken: `token-${index}`,
    }));
    const source = new LarkSource(store, { ...config, maxPages: 2 }, transport);
    const summary = await source.poll();
    // Events were read, so the pass is partial rather than failed; the point is that the unread tail is
    // reported and the cursor never moves past it.
    assert.equal(summary.status, "partial");
    assert.match(summary.errors[0]?.message ?? "", /maxPages/);
    const cursors = store.listSourceCursors("feishu", "cli_testapp");
    // Nothing was ever read fully, so no cursor may exist to skip the unread messages on the next poll.
    assert.deepEqual(cursors.map((cursor) => cursor.stream), []);
  });

  it("carries a transport failure as a per-stream error and keeps earlier data", async () => {
    const store = newStore();
    const transport = new FakeTransport();
    transport.pages = [{ items: [message("om_before000000")], hasMore: false, pageToken: null }];
    const source = new LarkSource(store, config, transport);
    await source.poll();
    transport.failure = new LarkHttpError("rate_limit", "Feishu is rate limiting this Source.", 429, 94020, "2026-11-26T02:05:00.000Z");
    const summary = await source.poll();
    assert.equal(summary.status, "failed");
    assert.equal(summary.errors[0]?.kind, "rate_limit");
    assert.equal(summary.errors[0]?.retryAt, "2026-11-26T02:05:00.000Z");
    assert.equal(store.listSourceInboxEvents({ sourceKind: "feishu", sourceInstanceId: "cli_testapp", limit: 50 }).length, 1);
  });

  it("asks the decision processor for the feishu channel only", async () => {
    const store = newStore();
    const transport = new FakeTransport();
    transport.pages = [{ items: [message("om_decide000000")], hasMore: false, pageToken: null }];
    const seen: Array<[string, string]> = [];
    const processor = {
      async processPending(kind: string, instanceId: string) {
        seen.push([kind, instanceId]);
        return { observed: 1, acted: 0, createdTickets: 0, createdFollowUpTickets: 0, deliveredFollowUps: 0, errors: [], decisions: [] };
      },
    };
    const source = new LarkSource(store, config, transport, () => new Date(), processor as unknown as SourceDecisionProcessor);
    const summary = await source.poll();
    assert.deepEqual(seen, [["feishu", "cli_testapp"]]);
    assert.equal(summary.observed, 1);
  });
});
