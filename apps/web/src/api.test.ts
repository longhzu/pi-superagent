import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api, confirmStop, createReviewSession, getAssistantHome, getAssistantWorkItem, getAssistantWorkItems,
  getProjectBrief, getReviewAudit, getReviewContext, getStopPreview, importReviewAnnotation, postAssistantMessage,
  postAssistantReadCursor, relocateReviewAnnotation, saveFeedbackDraft, setCsrf, setFeatureFlag,
  retryStop, submitReviewFeedback,
} from "./api";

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

  // P0-052: the new assistant-home client encodes optional parameters and never writes without CSRF.
  it("encodes home query parameters and omits the unset ones", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ focus: null }));
    vi.stubGlobal("fetch", fetchMock);

    await getAssistantHome({ projectId: "my app", period: "week" });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/home?projectId=my%20app&period=week");
    expect(init).toMatchObject({ method: "GET" });
    expect(init).not.toHaveProperty("body");
    expect(init.headers).not.toHaveProperty("x-csrf-token");
  });

  it("encodes work-item filters, cursor and limit", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ total: 0, items: [], nextCursor: null }));
    vi.stubGlobal("fetch", fetchMock);

    await getAssistantWorkItems({ metric: "accepted", period: "custom", from: "2026-12-01", to: "2026-12-31", q: "a b", cursor: "cur/sor", limit: 50 });

    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toContain("/api/assistant/work-items?");
    const parsed = new URL(url, "http://localhost").searchParams;
    expect(parsed.get("metric")).toBe("accepted");
    expect(parsed.get("period")).toBe("custom");
    expect(parsed.get("from")).toBe("2026-12-01");
    expect(parsed.get("q")).toBe("a b");
    expect(parsed.get("cursor")).toBe("cur/sor");
    expect(parsed.get("limit")).toBe("50");
  });

  it("escapes the work-item id in the detail URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ item: { id: "W/1" } }));
    vi.stubGlobal("fetch", fetchMock);

    await getAssistantWorkItem("W/1", { afterSeq: 3 });

    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/work-items/W%2F1?afterSeq=3");
  });

  it("sends the read-cursor write with the CSRF header and the shared body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ scopeKey: "global", seenSeq: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");

    const result = await postAssistantReadCursor({ scopeKey: "global", seenSeq: 5, snapshot: "tok" });

    expect(result).toEqual({ scopeKey: "global", seenSeq: 5 });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/read-cursor");
    expect(init).toMatchObject({
      method: "POST",
      body: "{\"scopeKey\":\"global\",\"seenSeq\":5,\"snapshot\":\"tok\"}",
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("propagates 400 and 409 error bodies as errors", async () => {
    const badRequest = new Response(JSON.stringify({ error: { code: "INVALID_ARGUMENT", message: "Invalid query: limit: too small." } }), { status: 400, headers: { "content-type": "application/json" } });
    const stale = new Response(JSON.stringify({ error: { code: "SNAPSHOT_STALE", message: "Snapshot is stale; refresh counts and the first page." } }), { status: 409, headers: { "content-type": "application/json" } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(badRequest)
      .mockResolvedValueOnce(stale);
    vi.stubGlobal("fetch", fetchMock);

    await expect(getAssistantWorkItems({ limit: 0 })).rejects.toThrow(/Invalid query/);
    setCsrf("test-csrf");
    await expect(postAssistantReadCursor({ scopeKey: "global", seenSeq: 1, snapshot: "tok" })).rejects.toThrow(/stale/i);
  });

  // P1-011: the stop preview GET carries no write headers; the stop POST carries CSRF and the bound set.
  it("requests the stop preview as a GET with no write headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ itemId: "W/1", revision: 1, inFlightTickets: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await getStopPreview("W/1");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/work-items/W%2F1/stop-preview");
    expect(init).toMatchObject({ method: "GET" });
    expect(init).not.toHaveProperty("body");
    expect(init.headers).not.toHaveProperty("x-csrf-token");
  });

  it("confirms a stop with the bound revision, mode, ticket set and CSRF", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ execution: { ok: true, stillRunning: 0, fullyCancelled: true, cancelledSteps: 1, reason: null }, outcomes: [] }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");

    const result = await confirmStop("W/1", { revision: 2, mode: "stopIncludingInFlight", ticketIds: ["T-1"], confirmToken: "tok" });

    expect(result.execution.fullyCancelled).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/work-items/W%2F1/stop");
    expect(init).toMatchObject({
      method: "POST",
      body: "{\"revision\":2,\"mode\":\"stopIncludingInFlight\",\"ticketIds\":[\"T-1\"],\"confirmToken\":\"tok\"}",
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("retries only through the explicit confirmation-bound retry route with CSRF", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      outcomes: [{ ticketId: "T-1", result: "stopped", note: null }],
      retryableBefore: ["T-1"],
    }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");
    const input = { revision: 2, mode: "stopIncludingInFlight" as const, ticketIds: ["T-1"], confirmToken: "tok" };

    const result = await retryStop("W/1", input);

    expect(result.retryableBefore).toEqual(["T-1"]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/work-items/W%2F1/stop/retry");
    expect(init).toMatchObject({
      method: "POST",
      body: JSON.stringify(input),
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("loads review context and audit pages as GETs with encoded scope parameters", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ itemId: "W/1", session: null }))
      .mockResolvedValueOnce(jsonResponse({ entries: [], nextCursor: null, total: 0 }));
    vi.stubGlobal("fetch", fetchMock);

    await getReviewContext("W/1", { sessionId: "RVS/1", ticketId: "T 1" });
    await getReviewAudit("W/1", { afterKey: "event:9", limit: 20 });

    const [contextUrl, contextInit] = fetchMock.mock.calls[0]!;
    expect(contextUrl).toBe("/api/assistant/work-items/W%2F1/review?sessionId=RVS%2F1&ticketId=T%201");
    expect(contextInit).toMatchObject({ method: "GET" });
    expect(contextInit).not.toHaveProperty("body");
    expect(contextInit.headers).not.toHaveProperty("x-csrf-token");
    const [auditUrl, auditInit] = fetchMock.mock.calls[1]!;
    expect(auditUrl).toBe("/api/assistant/work-items/W%2F1/review-audit?afterKey=event%3A9&limit=20");
    expect(auditInit).toMatchObject({ method: "GET" });
  });

  it("creates a review session with CSRF and binds the mapped ticket", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ session: { id: "RVS-1" }, duplicate: false }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");

    await createReviewSession("W/1", "T-1");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/work-items/W%2F1/review-sessions");
    expect(init).toMatchObject({
      method: "POST",
      body: "{\"ticketId\":\"T-1\"}",
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("saves a review-bound draft without submitting it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ draft: { id: "FBD-1", entries: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");
    const entries = [{
      noteId: "N-1", version: 2, body: "edited", source: "arca-manual", included: true, staleReason: null,
    }];

    await saveFeedbackDraft({ itemId: "W-1", sessionId: "RVS-1", candidate: "a".repeat(40), entries });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/feedback-draft");
    expect(init).toMatchObject({
      method: "POST",
      body: JSON.stringify({ itemId: "W-1", sessionId: "RVS-1", candidate: "a".repeat(40), entries }),
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("submits confirmed feedback and relocates annotations through CSRF-guarded item routes", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ result: { ok: true, inputId: "IN-1" } }))
      .mockResolvedValueOnce(jsonResponse({ relocation: { ok: true }, noteId: "N-2", version: 3 }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");
    const entries = [{
      noteId: "N-1", version: 1, body: "tighten", source: "arca-manual", included: true, staleReason: null,
    }];

    await submitReviewFeedback("W/1", {
      revision: 2, ticketId: "T-1", reviewSessionId: "RVS-1", candidate: "a".repeat(40), entries,
    });
    await relocateReviewAnnotation("W/1", "ANN/2", "RVS-1");

    const [submitUrl, submitInit] = fetchMock.mock.calls[0]!;
    expect(submitUrl).toBe("/api/assistant/work-items/W%2F1/feedback-submit");
    expect(submitInit).toMatchObject({
      method: "POST",
      body: JSON.stringify({
        revision: 2, ticketId: "T-1", reviewSessionId: "RVS-1", candidate: "a".repeat(40), entries,
      }),
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
    const [relocateUrl, relocateInit] = fetchMock.mock.calls[1]!;
    expect(relocateUrl).toBe("/api/assistant/work-items/W%2F1/review-annotations/ANN%2F2/relocate");
    expect(relocateInit).toMatchObject({
      method: "POST",
      body: "{\"sessionId\":\"RVS-1\"}",
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });

  it("imports an annotation draft through the session-bound CSRF-guarded route", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      import: { ok: true, reason: null, id: "ANN-1", duplicate: false },
    }));
    vi.stubGlobal("fetch", fetchMock);
    setCsrf("test-csrf");
    const draft = {
      noteId: "N-1",
      version: 1,
      file: "src/a.ts",
      lineRange: { start: 10, end: 12 },
      body: "Check the boundary.",
      source: "arca-manual",
      createdAt: "2026-12-20T01:00:00.000Z",
    };

    const result = await importReviewAnnotation("W/1", "RVS-1", draft);

    expect(result.import).toMatchObject({ ok: true, id: "ANN-1", duplicate: false });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/assistant/work-items/W%2F1/review-annotations");
    expect(init).toMatchObject({
      method: "POST",
      body: JSON.stringify({ sessionId: "RVS-1", draft }),
      headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
    });
  });
});
