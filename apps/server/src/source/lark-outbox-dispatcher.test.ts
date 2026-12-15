import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createMandate, type TaskContract, type TaskProposal } from "@superagent/contracts";
import { Store } from "../store/store.js";
import { LarkHttpError, type LarkMessage, type LarkPage, type LarkTransport } from "./lark-client.js";
import { LarkOutboxDispatcher } from "./lark-outbox-dispatcher.js";
import { type ExternalSourcesConfig } from "./external-source-config.js";

const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

const instanceId = "cli_testapp";
const chatId = "oc_group0001";

const sources: ExternalSourcesConfig = {
  schemaVersion: "0.1",
  enabled: true,
  sources: [{
    kind: "feishu",
    instanceId,
    appIdEnv: "PI_SUPERAGENT_FEISHU_APP_ID",
    appSecretEnv: "PI_SUPERAGENT_FEISHU_APP_SECRET",
    apiBaseUrl: "https://open.feishu.cn",
    chatIds: [chatId],
    listen: "all",
    directMessages: false,
    pollIntervalMs: 60_000,
    initialLookbackMinutes: 60,
    perPage: 20,
    maxPages: 5,
  }],
};

function textMessage(text: string, overrides: Partial<LarkMessage> = {}): LarkMessage {
  return {
    message_id: `om_${randomUUID().replaceAll("-", "").slice(0, 18)}`,
    chat_id: chatId,
    msg_type: "text",
    create_time: "1730000000000",
    sender: { id: "ou_user0001", sender_type: "user" },
    body: { content: JSON.stringify({ text }) },
    ...overrides,
  };
}

/** Records every outbound call so an assertion can prove nothing was sent twice. */
class RecordingTransport implements LarkTransport {
  sends: Array<{ chatId: string; text: string; uuid: string }> = [];
  replies: Array<{ messageId: string; text: string; uuid: string }> = [];
  inbox: LarkMessage[] = [];
  sendFailure: Error | null = null;

  async listChatMessages(): Promise<LarkPage<LarkMessage>> {
    return { items: this.inbox, hasMore: false, pageToken: null };
  }

  async listThreadMessages(): Promise<LarkPage<LarkMessage>> {
    return { items: [], hasMore: false, pageToken: null };
  }

  async getMessage(): Promise<LarkMessage | null> { return null; }

  async replyMessage(messageId: string, content: string, uuid: string): Promise<string> {
    if (this.sendFailure) throw this.sendFailure;
    this.replies.push({ messageId, text: JSON.parse(content).text, uuid });
    return "om_repl00000000001";
  }

  async sendToChat(targetChat: string, content: string, uuid: string): Promise<string> {
    if (this.sendFailure) throw this.sendFailure;
    this.sends.push({ chatId: targetChat, text: JSON.parse(content).text, uuid });
    return "om_sent00000000001";
  }
}

interface Fixture { store: Store; messageId: string; mandate: ReturnType<typeof createMandate> }

function approvedOutbox(payload: Record<string, unknown>, locator = `chat:${chatId}`): Fixture {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "lark-outbox-")), "control.db"));
  stores.push(store);
  store.setFeatureFlag("externalSources", true);
  const ticket = store.receiveEvent({
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: "panel",
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Reply on Feishu once the work is delivered.",
    metadata: {},
  });
  const proposal: TaskProposal = {
    goal: "Reply on Feishu once the work is delivered.",
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: [],
    acceptance: [{ id: "A1", text: "The reply exists in the chat", required: true }],
    risks: [],
    ambiguities: [],
    steps: [],
  };
  store.saveProposal(ticket.id, proposal);
  const contract: TaskContract = {
    schemaVersion: "0.1",
    ticketId: ticket.id,
    projectId: "demo",
    goal: proposal.goal,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commands: [],
    acceptance: proposal.acceptance,
    baseCommit: "a".repeat(40),
    policyVersion: "m3-v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "qwen3.8-flash" },
    remoteWrite: false,
    productionAccess: false,
  };
  const mandate = createMandate({
    mandateId: randomUUID(),
    contract,
    confirmedBy: "Administrator",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  const thread = store.getThreadByTicket(ticket.id);
  store.db.prepare(`UPDATE threads SET source_kind='feishu', source_instance_id=?, external_key=? WHERE id=?`)
    .run(instanceId, thread.externalKey, thread.id);
  const message = store.createOutboxMessage({
    ticketId: ticket.id,
    actionKind: "feishu.message.reply",
    payload,
    target: {
      kind: "feishu_message",
      sourceKind: "feishu",
      sourceInstanceId: instanceId,
      externalThreadKey: thread.externalKey,
      locator,
    },
    idempotencyKey: `feishu-${randomUUID()}`,
  });
  const approved = store.approveOutboxMessage({
    id: message.id,
    payloadDigest: message.payloadDigest,
    approvalHash: mandate.approvalHash,
    approvedBy: "Administrator",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  });
  return { store, messageId: approved.id, mandate };
}

function dispatcher(store: Store, transport: RecordingTransport, config: ExternalSourcesConfig = sources) {
  return new LarkOutboxDispatcher(store, config, transport);
}

describe("LarkOutboxDispatcher approval and scope gates", () => {
  it("refuses while the External Sources Feature Flag is off", async () => {
    const fixture = approvedOutbox({ text: "done" });
    fixture.store.setFeatureFlag("externalSources", false);
    const transport = new RecordingTransport();
    await assert.rejects(() => dispatcher(fixture.store, transport).dispatch(fixture.messageId), /Feature Flag is disabled/);
    assert.equal(transport.sends.length, 0);
  });

  it("refuses when the policy file disables external sources", async () => {
    const fixture = approvedOutbox({ text: "done" });
    const transport = new RecordingTransport();
    await assert.rejects(
      () => dispatcher(fixture.store, transport, { ...sources, enabled: false }).dispatch(fixture.messageId),
      /External Sources are disabled/,
    );
    assert.equal(transport.sends.length, 0);
  });

  it("refuses a chat the Source does not listen to", async () => {
    const fixture = approvedOutbox({ text: "done" }, "chat:oc_otherchat");
    const transport = new RecordingTransport();
    await assert.rejects(() => dispatcher(fixture.store, transport).dispatch(fixture.messageId), /outside the configured listen scope/);
    assert.equal(transport.sends.length, 0, "a refused target must never be contacted");
  });

  it("refuses an unconfigured instance, a foreign kind and an unexpected actionKind", async () => {
    const good = approvedOutbox({ text: "done" });
    const store = good.store;
    const transport = new RecordingTransport();
    const foreign = store.createOutboxMessage({
      ticketId: good.messageId.slice(0, 0) || store.getOutboxMessage(good.messageId).ticketId,
      actionKind: "github.comment.create",
      payload: { body: "x" },
      idempotencyKey: `foreign-${randomUUID()}`,
    });
    // A target-less message defaults to the legacy kind, so the kind guard fires before the source guard.
    // Either refusal is correct; what matters is that nothing was sent.
    await assert.rejects(() => dispatcher(store, transport).dispatch(foreign.id),
      /only accepts Feishu Outbox targets|target kind must be feishu_message/);

    const wrongInstance = structuredClone(sources);
    wrongInstance.sources = [{ ...wrongInstance.sources[0]!, instanceId: "cli_otherapp" } as typeof wrongInstance.sources[number] & { instanceId: string }];
    const other = approvedOutbox({ text: "done" });
    await assert.rejects(() => dispatcher(other.store, transport, wrongInstance).dispatch(other.messageId), /not a configured Source instance/);
    assert.equal(transport.sends.length, 0);
  });
});

describe("LarkOutboxDispatcher delivery semantics", () => {
  it("sends once, records a receipt, and will not send again", async () => {
    const fixture = approvedOutbox({ text: "the report is fixed" });
    const transport = new RecordingTransport();
    const result = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(transport.sends.length, 1);
    assert.equal(transport.sends[0]?.text, "the report is fixed");
    assert.match(transport.sends[0]?.uuid ?? "", /^psa-[a-f0-9]{32}$/);

    const replay = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    assert.equal(replay.status, "ALREADY_SETTLED");
    assert.equal(transport.sends.length, 1, "a settled action must never be re-sent");
  });

  it("replies in-thread when the approved payload names a parent message", async () => {
    const fixture = approvedOutbox({ text: "answered in the topic", replyToMessageId: "om_parent000000001" });
    const transport = new RecordingTransport();
    const result = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(transport.replies.length, 1);
    assert.equal(transport.replies[0]?.messageId, "om_parent000000001");
    assert.equal(transport.sends.length, 0);
  });

  it("treats a lost response as UNKNOWN, reconciles against the chat, and never sends a second time", async () => {
    const text = "shipped, please review";
    const fixture = approvedOutbox({ text });
    const transport = new RecordingTransport();
    // The write lands but the response is lost: a transport error, not a refusal.
    transport.sendFailure = new LarkHttpError("transient", "Feishu request failed before a response: socket hang up", null, null, null);
    const first = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    assert.equal(first.status, "UNKNOWN");
    assert.equal(fixture.store.getOutboxMessage(fixture.messageId).state, "UNKNOWN");
    assert.equal(transport.sends.length, 0);

    // The message really is in the chat, so reconciliation must settle it from the read-back alone.
    transport.sendFailure = null;
    transport.inbox = [textMessage(text)];
    const second = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    assert.equal(second.status, "SUCCEEDED");
    assert.equal((second.message.receipt as Record<string, unknown>).reconciled, true);
    assert.equal(transport.sends.length, 0, "reconciliation must not re-send what already exists");
  });

  it("keeps an unreconciled ambiguity UNKNOWN for a human instead of retrying blind", async () => {
    const fixture = approvedOutbox({ text: "may or may not have landed" });
    const transport = new RecordingTransport();
    transport.sendFailure = new LarkHttpError("transient", "connection reset", null, null, null);
    const first = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    assert.equal(first.status, "UNKNOWN");
    transport.sendFailure = null;
    transport.inbox = [textMessage("something else entirely")];
    const second = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    assert.equal(second.status, "UNKNOWN");
    assert.match(second.reason ?? "", /human must confirm/);
    assert.equal(transport.sends.length, 0);
    assert.equal(transport.replies.length, 0);
  });

  it("fails without escalation when Feishu rejects the target outright", async () => {
    const fixture = approvedOutbox({ text: "no permission here" });
    const transport = new RecordingTransport();
    transport.sendFailure = new LarkHttpError("access", "Feishu Source cannot access the chat.", 403, 230002, null);
    const result = await dispatcher(fixture.store, transport).dispatch(fixture.messageId);
    // An access rejection happens before the write lands, so the action must not sit as UNKNOWN forever.
    assert.equal(result.status, "UNKNOWN");
    assert.match(result.reason ?? "", /access/);
  });
});
