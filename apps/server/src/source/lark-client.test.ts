import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { LarkClient, LarkHttpError, type LarkMessage } from "./lark-client.js";

interface Recorded {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function envelope(data: unknown, extra: Record<string, unknown> = {}) {
  return { code: 0, msg: "ok", data, ...extra };
}

function stubFetch(
  respond: (call: Recorded) => { status?: number; body: unknown; headers?: Record<string, string> },
  calls: Recorded[] = [],
) {
  return (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const recorded: Recorded = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(recorded);
    const result = respond(recorded);
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json", ...(result.headers ?? {}) },
    });
  }) as unknown as typeof fetch;
}

function message(overrides: Partial<LarkMessage> = {}): LarkMessage {
  return {
    message_id: "om_AAAAAAAAAAAAAAAAAAAAAA",
    chat_id: "oc_groupchat",
    msg_type: "text",
    create_time: "1730000000000",
    sender: { id: "ou_user", name: "Ada", sender_type: "user" },
    body: { content: JSON.stringify({ text: "hello" }) },
    ...overrides,
  };
}

const credentials = { appId: "cli_testapp", appSecret: "test-secret-value" };

describe("LarkClient credential handling", () => {
  it("fetches a tenant token once and reuses it until it nears expiry", async () => {
    let nowMs = Date.parse("2026-11-26T00:00:00.000Z");
    const calls: Recorded[] = [];
    const client = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
        ? { body: { code: 0, msg: "ok", tenant_access_token: "t-token-abc", expire: 3600 } }
        : { body: envelope({ items: [message()], has_more: false }) }, calls),
      now: () => new Date(nowMs),
    });
    await client.listChatMessages("oc_groupchat");
    await client.listChatMessages("oc_groupchat");
    const tokenCalls = calls.filter((call) => call.url.pathname.includes("tenant_access_token"));
    assert.equal(tokenCalls.length, 1, "the token must be cached across calls");
    assert.deepEqual(tokenCalls[0]?.body, { app_id: "cli_testapp", app_secret: "test-secret-value" });

    // Advance past the expiry window and confirm exactly one refresh happens.
    nowMs += 3_600 * 1_000;
    await client.listChatMessages("oc_groupchat");
    assert.equal(calls.filter((call) => call.url.pathname.includes("tenant_access_token")).length, 2);
  });

  it("shares one in-flight token request between concurrent callers", async () => {
    const calls: Recorded[] = [];
    const client = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
        ? { body: { code: 0, tenant_access_token: "t-shared", expire: 3600 } }
        : { body: envelope({ items: [], has_more: false }) }, calls),
    });
    await Promise.all([client.listChatMessages("oc_a"), client.listChatMessages("oc_b"), client.listChatMessages("oc_c")]);
    assert.equal(calls.filter((call) => call.url.pathname.includes("tenant_access_token")).length, 1);
  });

  it("never puts the app secret or the token into an error message", async () => {
    const calls: Recorded[] = [];
    const client = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch(() => ({ status: 401, body: { code: 99991663, msg: "invalid tenant access token" } }), calls),
    });
    await assert.rejects(() => client.listChatMessages("oc_groupchat"), (error: unknown) => {
      assert.ok(error instanceof LarkHttpError);
      assert.equal(error.kind, "authentication");
      assert.ok(!error.message.includes("test-secret-value"), "the app secret must not be echoed");
      assert.ok(!/t-token|Bearer/.test(error.message), "no bearer material must reach the message");
      return true;
    });
  });

  it("refuses a non cli_ app id or an empty secret before any request", () => {
    const calls: Recorded[] = [];
    assert.throws(() => new LarkClient({ appId: "app-not-prefixed", appSecret: "x", fetchImpl: stubFetch(() => ({ body: {} }), calls) }));
    assert.throws(() => new LarkClient({ appId: "cli_ok", appSecret: "  ", fetchImpl: stubFetch(() => ({ body: {} }), calls) }));
    assert.equal(calls.length, 0);
  });
});

describe("LarkClient transport discipline", () => {
  it("refuses a pagination response that claims more data without advancing", async () => {
    const calls: Recorded[] = [];
    const client = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch((call) => {
        if (call.url.pathname.includes("tenant_access_token")) return { body: { code: 0, tenant_access_token: "t", expire: 3600 } };
        return { body: envelope({ items: [message()], has_more: true, page_token: call.url.searchParams.get("page_token") ?? "same" }) };
      }, calls),
    });
    // An echoing page_token means the server would loop forever.
    await assert.rejects(() => client.listChatMessages("oc_groupchat", { pageToken: "same" }), /did not advance/);
    // has_more without any token at all means the history is incomplete and cannot be trusted.
    const missingToken = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
        ? { body: { code: 0, tenant_access_token: "t", expire: 3600 } }
        : { body: envelope({ items: [message()], has_more: true }) }),
    });
    await assert.rejects(() => missingToken.listChatMessages("oc_groupchat"), /did not advance/);
  });

  it("classifies documented Feishu codes instead of lumping them together", async () => {
    const cases: Array<{ code: number; status: number; kind: string }> = [
      { code: 94020, status: 400, kind: "rate_limit" },
      { code: 99991668, status: 400, kind: "access" },
      { code: 230002, status: 400, kind: "access" },
      { code: 99991663, status: 400, kind: "authentication" },
      { code: 0, status: 503, kind: "transient" },
      { code: 19001, status: 400, kind: "protocol" },
    ];
    for (const testCase of cases) {
      const calls: Recorded[] = [];
      const client = new LarkClient({
        ...credentials,
        fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
          ? { body: { code: 0, tenant_access_token: "t", expire: 3600 } }
          : { status: testCase.status, body: { code: testCase.code, msg: "stub" } }, calls),
      });
      await assert.rejects(() => client.listChatMessages("oc_groupchat"), (error: unknown) => {
        assert.ok(error instanceof LarkHttpError, `case ${testCase.code}`);
        assert.equal(error.kind, testCase.kind, `code ${testCase.code} -> ${error.kind}`);
        return true;
      });
    }
  });

  it("honours retry-after only for retryable kinds", async () => {
    const client = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
        ? { body: { code: 0, tenant_access_token: "t", expire: 3600 } }
        : { status: 429, body: { code: 94020, msg: "rate limited" }, headers: { "retry-after": "30" } }),
    });
    await assert.rejects(() => client.listChatMessages("oc_groupchat"), (error: unknown) => {
      assert.ok(error instanceof LarkHttpError);
      assert.ok(error.retryAt !== null && Date.parse(error.retryAt) > Date.now());
      return true;
    });
  });

  it("refuses a target or thread id that does not match the documented shapes", async () => {
    const calls: Recorded[] = [];
    const client = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
        ? { body: { code: 0, tenant_access_token: "t", expire: 3600 } }
        : { body: envelope({ items: [], has_more: false }) }, calls),
    });
    await assert.rejects(() => client.listChatMessages("chat-without-prefix"), /malformed/);
    await assert.rejects(() => client.listThreadMessages("nope_1"), /malformed/);
    await assert.rejects(() => client.sendToChat("evil`$(rm -rf)`", "text", "uuid"), /malformed/);
    await assert.rejects(() => client.replyMessage("om_nope!", "text", "uuid"), /malformed/);
    assert.equal(calls.filter((call) => !call.url.pathname.includes("tenant_access_token")).length, 0, "no request may leave for a malformed id");
  });

  it("treats an accepted write without a message id as a protocol failure, not a success", async () => {
    const client = new LarkClient({
      ...credentials,
      fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
        ? { body: { code: 0, tenant_access_token: "t", expire: 3600 } }
        : { body: envelope({}) }),
    });
    await assert.rejects(() => client.sendToChat("oc_groupchat", "text", "u-1"), /without returning a message id/);
  });

  it("pins every request to the configured API origin", async () => {
    const calls: Recorded[] = [];
    const client = new LarkClient({
      ...credentials,
      apiBaseUrl: "http://127.0.0.1:8099",
      fetchImpl: stubFetch((call) => call.url.pathname.includes("tenant_access_token")
        ? { body: { code: 0, tenant_access_token: "t", expire: 3600 } }
        : { body: envelope({ items: [message()], has_more: false }) }, calls),
    });
    const result = await client.listChatMessages("oc_groupchat");
    assert.equal(result.items.length, 1);
    assert.equal(new Set(calls.map((call) => call.url.origin)).size, 1);
    assert.equal(calls[0]?.url.origin, "http://127.0.0.1:8099");
  });
});
