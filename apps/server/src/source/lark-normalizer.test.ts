import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { larkTime, normalizeLarkMessage, type LarkNormalizeContext } from "./lark-normalizer.js";
import type { LarkMessage } from "./lark-client.js";

const context: LarkNormalizeContext = {
  instanceId: "cli_testapp",
  receivedAt: "2026-11-26T01:00:00.000Z",
  botOpenId: "ou_bot",
  botAppId: "cli_testapp",
};

function message(overrides: Partial<LarkMessage> = {}): LarkMessage {
  return {
    message_id: "om_message0001",
    chat_id: "oc_group0001",
    msg_type: "text",
    create_time: "1730000000000",
    sender: { id: "ou_user0001", name: "Ada", sender_type: "user" },
    body: { content: JSON.stringify({ text: "please fix the report" }) },
    ...overrides,
  };
}

describe("normalizeLarkMessage", () => {
  it("binds an ordinary message to its chat thread", () => {
    const event = normalizeLarkMessage(message(), context);
    assert.ok(event);
    assert.equal(event.sourceKind, "feishu");
    assert.equal(event.sourceInstanceId, "cli_testapp");
    assert.equal(event.externalThreadKey, "chat:oc_group0001");
    assert.equal(event.eventType, "message.created");
    assert.equal(event.repositoryHint, "oc_group0001");
    assert.equal(event.metadata.untrustedSourceText, true);
    assert.equal(event.body, "please fix the report");
  });

  it("binds a topic message to its thread rather than the chat", () => {
    const event = normalizeLarkMessage(message({ thread_id: "omt_topic0001" }), context);
    assert.ok(event);
    assert.equal(event.externalThreadKey, "thread:omt_topic0001");
    assert.equal(event.metadata.threadId, "omt_topic0001");
  });

  it("drops the Source application's own messages so it cannot talk to itself", () => {
    assert.equal(normalizeLarkMessage(message({ sender: { id: "ou_bot", sender_type: "user" } }), context), null);
    assert.equal(normalizeLarkMessage(message({ sender: { id: "ou_any", sender_type: "app" } }), context), null);
    assert.equal(normalizeLarkMessage(message({ sender: { id: "ou_any", sender_type: "user", open_bot_id: "cli_testapp" } }), context), null);
  });

  it("keeps one identity for the same message revision and a distinct one after an edit", () => {
    const first = normalizeLarkMessage(message(), context);
    const replay = normalizeLarkMessage(message(), context);
    const edited = normalizeLarkMessage(message({ update_time: "1730000600000" }), context);
    assert.ok(first && replay && edited);
    // ids are random per row, so dedup is proven on the key the unique index actually uses.
    assert.equal(first.dedupKey, replay.dedupKey);
    assert.equal(first.externalEventId, replay.externalEventId);
    assert.notEqual(edited.dedupKey, first.dedupKey);
    assert.equal(edited.eventType, "message.updated");
  });

  it("records a deletion as its own event instead of pretending the text still stands", () => {
    const event = normalizeLarkMessage(message({ deleted: true }), context);
    assert.ok(event);
    assert.equal(event.eventType, "message.deleted");
    assert.equal(event.metadata.deleted, true);
  });

  it("substitutes mention names for the placeholder keys", () => {
    const event = normalizeLarkMessage(message({
      body: { content: JSON.stringify({ text: "@_user_1 please review" }) },
      mentions: [{ key: "@_user_1", name: "Ben" }],
    }), context);
    assert.ok(event);
    assert.equal(event.body, "@Ben please review");
    assert.deepEqual(event.metadata.mentions, [{ key: "@_user_1", name: "Ben", id: null }]);
  });

  it("flattens a rich post in either documented shape and labels what it cannot read", () => {
    // im/v1/messages carries title and content at the top level of a post payload.
    const topLevel = normalizeLarkMessage(message({
      msg_type: "post",
      body: { content: JSON.stringify({ title: "Build", content: [[{ tag: "text", text: "line one" }], [{ tag: "text", text: "line two" }]] }) },
    }), context);
    assert.ok(topLevel);
    assert.equal(topLevel.body, "Build\nline one\nline two");
    // A localized card nests the same fields per language.
    const localized = normalizeLarkMessage(message({
      msg_type: "post",
      body: { content: JSON.stringify({ post: { zh_cn: { title: "构建", content: [[{ text: "第一行" }]] } } }) },
    }), context);
    assert.ok(localized);
    assert.equal(localized.body, "构建\n第一行");
    const card = normalizeLarkMessage(message({ msg_type: "interactive", body: { content: JSON.stringify({ card: { a: 1 } }) } }), context);
    assert.ok(card);
    assert.equal(card.body, "[interactive message]");
  });

  it("keeps unreadable payload text visible rather than dropping it", () => {
    const event = normalizeLarkMessage(message({ body: { content: "{ not json" } }), context);
    assert.ok(event);
    assert.equal(event.body, "{ not json");
  });

  it("refuses identifiers that do not match the documented shapes", () => {
    assert.equal(normalizeLarkMessage(message({ message_id: "not-an-om-id" }), context), null);
    assert.equal(normalizeLarkMessage(message({ chat_id: "wrong" }), context), null);
  });

  it("accepts epoch-millisecond and ISO time forms, and rejects junk", () => {
    assert.equal(larkTime("1730000000000"), "2024-10-27T03:33:20.000Z");
    assert.equal(larkTime("2024-10-27T03:33:20.000Z"), "2024-10-27T03:33:20.000Z");
    assert.throws(() => larkTime("yesterday"), /Unreadable Feishu message time/);
  });

  it("clips oversized titles and bodies to the stored bounds", () => {
    const event = normalizeLarkMessage(message({
      body: { content: JSON.stringify({ text: `first line\n${"x".repeat(150_000)}` }) },
    }), context);
    assert.ok(event);
    assert.equal(event.title, "first line");
    assert.ok((event.body ?? "").length <= 100_000);
  });
});
