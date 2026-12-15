import { createHash } from "node:crypto";
import { LARK_CHAT_ID, LARK_MESSAGE_ID, type LarkMessage } from "../lark-client.js";

// Loopback Feishu stand-in for the S40 rehearsal. Like the GitHub fixture it is a bound fetch, not a
// server, and it can never certify a gate: its origin is not a public HTTPS API host, so the outcome
// rules refuse PASS by construction.
export interface FixtureLarkMessage extends LarkMessage {}

export interface LarkFixtureRequestLog {
  method: string;
  path: string;
  query: Record<string, string>;
  authenticated: boolean;
}

export interface LarkFixtureFault {
  match: { method: string; pathIncludes: string };
  status?: number;
  code?: number;
  /** When true the write is applied to the fixture state before the response is lost (S48-class case). */
  appliesWrite?: boolean;
  transportFailure?: boolean;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 24);
}

function envelope(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function ok(data: unknown, extra: Record<string, unknown> = {}) {
  return envelope(200, { code: 0, msg: "ok", data, ...extra });
}

export class LarkApiFixture {
  readonly chatId: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly botOpenId: string;
  readonly requests: LarkFixtureRequestLog[] = [];
  readonly sentMessages: Array<{ chatId: string; text: string; uuid: string; messageId: string; replyTo: string | null }> = [];
  readonly seenUuids = new Set<string>();

  private readonly messages: LarkMessage[] = [];
  private readonly faults: Array<LarkFixtureFault & { consumed?: boolean }> = [];
  private nextOrdinal = 0;

  constructor(options: { chatId?: string; appId?: string; botOpenId?: string } = {}) {
    this.chatId = options.chatId ?? "oc_fixturechat";
    this.appId = options.appId ?? "cli_fixtureapp";
    this.appSecret = "fixture-app-secret-not-a-real-credential";
    this.botOpenId = options.botOpenId ?? "ou_fixturebot";
    if (!LARK_CHAT_ID.test(this.chatId)) throw new Error("Fixture chatId must use the oc_ form.");
  }

  get apiBaseUrl(): string {
    return "https://lark-fixture.invalid";
  }

  get writes(): number {
    return this.sentMessages.length;
  }

  addMessage(input: {
    text: string;
    senderId?: string;
    senderType?: string;
    createTimeMs?: number;
    updateTimeMs?: number;
    threadId?: string | null;
    parentId?: string | null;
    rootId?: string | null;
    deleted?: boolean;
    mentions?: Array<{ key: string; name?: string }>;
  }): LarkMessage {
    const created = input.createTimeMs ?? Date.parse("2026-11-26T00:00:00.000Z") + this.nextOrdinal * 60_000;
    const message: LarkMessage = {
      message_id: `om_${digest([input.text, this.nextOrdinal, Date.now()]).padEnd(18, "0").slice(0, 18)}`,
      chat_id: this.chatId,
      msg_type: input.mentions ? "post" : "text",
      create_time: String(created),
      sender: {
        id: input.senderId ?? "ou_fixtureuser",
        name: "Fixture User",
        sender_type: input.senderType ?? "user",
      },
      body: { content: JSON.stringify(input.mentions
        ? { title: input.text, content: [[{ tag: "text", text: input.text }]] }
        : { text: input.text }) },
    };
    // Assigned after construction so absent optional fields stay absent rather than undefined-valued.
    if (input.updateTimeMs !== undefined) message.update_time = String(input.updateTimeMs);
    if (input.threadId) message.thread_id = input.threadId;
    if (input.parentId) message.parent_id = input.parentId;
    if (input.rootId) message.root_id = input.rootId;
    if (input.deleted === true) message.deleted = true;
    if (input.mentions) message.mentions = input.mentions.map((mention) => ({ key: mention.key, ...(mention.name ? { name: mention.name } : {}) }));
    this.nextOrdinal += 1;
    this.messages.push(message);
    return message;
  }

  addFault(fault: LarkFixtureFault): void {
    this.faults.push({ ...fault });
  }

  /** Bound transport for LarkClient; enforces the bearer the client obtained from the token endpoint. */
  fetch: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const query = Object.fromEntries(url.searchParams.entries());
    const token = headers.get("authorization");
    this.requests.push({
      method,
      path: url.pathname,
      query,
      authenticated: token === "Bearer fixture-tenant-token",
    });
    if (url.origin !== new URL(this.apiBaseUrl).origin) {
      return envelope(400, { code: 19001, msg: "fixture origin mismatch" });
    }
    if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { app_id?: string; app_secret?: string };
      if (body.app_id !== this.appId || body.app_secret !== this.appSecret) {
        return envelope(400, { code: 99991663, msg: "invalid credential" });
      }
      return ok({}, { tenant_access_token: "fixture-tenant-token", expire: 3600 });
    }
    if (token !== "Bearer fixture-tenant-token") {
      return envelope(400, { code: 99991663, msg: "missing tenant token" });
    }

    const fault = this.takeFault(method, url.pathname);
    if (fault?.transportFailure) {
      // The write is applied first when declared, so a lost response really is a lost response.
      if (fault.appliesWrite === true) this.applyWrite(method, url, query, init);
      throw new TypeError("Fixture transport failure before any response was received.");
    }
    const applied = this.applyWrite(method, url, query, init);
    if (fault?.status !== undefined && fault.appliesWrite !== true) {
      return envelope(fault.status, { code: fault.code ?? 19001, msg: "fixture injected fault" });
    }
    if (applied) return applied;
    return this.read(method, url, query);
  };

  private applyWrite(
    method: string,
    url: URL,
    query: Record<string, string>,
    init?: RequestInit,
  ): Response | null {
    if (method !== "POST") return null;
    const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string; receive_id?: string; uuid?: string };
    const isSend = url.pathname === "/open-apis/im/v1/messages";
    const isReply = /\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname);
    if (!isSend && !isReply) return null;
    const replyTo = isReply ? decodeURIComponent(url.pathname.split("/")[4] ?? "") : null;
    if (replyTo && !LARK_MESSAGE_ID.test(replyTo)) {
      return envelope(400, { code: 230001, msg: "unknown parent message" });
    }
    const uuid = typeof body.uuid === "string" ? body.uuid : "";
    const duplicate = uuid !== "" && this.seenUuids.has(uuid);
    const text = typeof body.content === "string" ? (JSON.parse(body.content) as { text?: string }).text ?? "" : "";
    const existing = duplicate ? this.sentMessages.find((entry) => entry.uuid === uuid) : undefined;
    const messageId = existing?.messageId ?? `om_sent${digest([uuid, text]).slice(0, 14)}`;
    if (!existing) {
      this.seenUuids.add(uuid);
      this.sentMessages.push({
        chatId: query.receive_id_type === "chat_id" ? String(body.receive_id ?? "") : this.chatId,
        text,
        uuid,
        messageId,
        replyTo,
      });
      // A delivered reply becomes part of the readable history, exactly as the real API behaves.
      this.messages.push({
        message_id: messageId,
        chat_id: this.chatId,
        msg_type: "text",
        create_time: String(Date.now()),
        sender: { id: this.botOpenId, sender_type: "app" },
        body: { content: JSON.stringify({ text }) },
        ...(replyTo ? { parent_id: replyTo } : {}),
      });
    }
    return ok({ message_id: messageId });
  }

  private read(method: string, url: URL, query: Record<string, string>): Response {
    if (method === "GET" && url.pathname === "/open-apis/im/v1/messages") {
      if (query.container_id_type !== "chat" || !query.container_id) {
        return envelope(400, { code: 99991668, msg: "unsupported container" });
      }
      const scoped = this.messages
        .filter((item) => item.chat_id === query.container_id)
        .filter((item) => !query.start_time || Number(item.create_time) >= Number(query.start_time))
        .sort((left, right) => Number(left.create_time) - Number(right.create_time));
      const pageSize = Math.max(1, Number(query.page_size ?? 20));
      const offset = query.page_token ? Number(query.page_token) || scoped.length : 0;
      const pageItems = scoped.slice(offset, offset + pageSize);
      const hasMore = offset + pageSize < scoped.length;
      return ok({
        items: pageItems,
        has_more: hasMore,
        ...(hasMore ? { page_token: String(offset + pageSize) } : {}),
      });
    }
    if (method === "GET" && url.pathname === "/open-apis/im/v1/messages/mget") {
      const wanted = (query.message_ids ?? "").split(",").filter(Boolean);
      return ok({ messages: this.messages.filter((item) => wanted.includes(item.message_id)) });
    }
    const threadMatch = /^\/open-apis\/im\/v1\/threads\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === "GET" && threadMatch) {
      const threadId = decodeURIComponent(threadMatch[1] ?? "");
      return ok({ items: this.messages.filter((item) => item.thread_id === threadId), has_more: false });
    }
    const single = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && single) {
      const found = this.messages.find((item) => item.message_id === decodeURIComponent(single[1] ?? ""));
      return found ? ok({ items: [found] }) : envelope(400, { code: 230001, msg: "not found" });
    }
    return envelope(400, { code: 19001, msg: `unsupported fixture route ${method} ${url.pathname}` });
  }

  /** Faults are consumed once, so a rehearsal can prove a retry path without disabling it forever. */
  private takeFault(method: string, path: string): (LarkFixtureFault & { consumed?: boolean }) | null {
    const match = this.faults.find((fault) => !fault.consumed
      && fault.match.method === method
      && path.includes(fault.match.pathIncludes));
    if (!match) return null;
    match.consumed = true;
    return match;
  }
}
