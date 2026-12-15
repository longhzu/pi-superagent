import { afterEach, describe, expect, it, vi } from "vitest";
import { api, getProjectBrief, postAssistantMessage, setCsrf, setFeatureFlag } from "./api";

function jsonResponse(body: unknown = { ok: true }): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("panel API requests", () => {
  it("sends an empty JSON object for a body-less POST command", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");

    await api("/api/auth/logout", { method: "POST" });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/auth/logout");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      body: "{}",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": "test-csrf",
        "x-superagent-protocol": "0.2",
      },
    });
  });

  it("preserves an explicit JSON request body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    await api("/api/router/pause", { method: "POST", body: { paused: true } });

    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ body: "{\"paused\":true}" });
  });

  it("does not add a body or write headers to GET requests", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    await api("/api/overview");

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init).toMatchObject({ method: "GET" });
    expect(init).not.toHaveProperty("body");
    expect(init.headers).not.toHaveProperty("content-type");
    expect(init.headers).not.toHaveProperty("x-csrf-token");
  });

  it("sends an assistant message with its idempotency key and escapes the session id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ message: { id: "AMSG-1" }, reply: { id: "AMSG-2" } }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");

    const result = await postAssistantMessage("ASM/1", { content: "你好", idempotencyKey: "panel-key" });

    expect(result).toEqual({ message: { id: "AMSG-1" }, reply: { id: "AMSG-2" } });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/sessions/ASM%2F1/messages");
    expect(init).toMatchObject({
      method: "POST",
      body: "{\"content\":\"你好\",\"idempotencyKey\":\"panel-key\"}",
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("toggles a Feature Flag through the guarded feature route", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ features: { assistant: false } }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");

    await setFeatureFlag("assistant", false);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/features/assistant");
    expect(init).toMatchObject({
      method: "POST",
      body: "{\"enabled\":false}",
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("builds the project brief URL from the project id and sends no write headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ brief: {} }));
    vi.stubGlobal("fetch", fetchMock);

    await getProjectBrief("my app");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/brief?projectId=my%20app");
    expect(init).toMatchObject({ method: "GET" });
    expect(init).not.toHaveProperty("body");
  });
});
