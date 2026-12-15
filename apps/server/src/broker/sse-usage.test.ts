import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { SseUsageObserver } from "./sse-usage.js";

describe("SSE usage observer", () => {
  it("reads top-level and choice usage across CRLF and arbitrary chunk boundaries", () => {
    const observer = new SseUsageObserver();
    const stream = [
      'data: {"id":"resp-1","choices":[{"delta":{"content":"OK"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls","usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_cache_hit_tokens":3}}]}\r\n\r\n',
      'data: {"usage":{"prompt_tokens":11,"completion_tokens":2,"total_tokens":13}}\r\n\r\n',
      "data: [DONE]\r\n\r\n",
    ].join("");
    for (let index = 0; index < stream.length; index += 7) observer.push(stream.slice(index, index + 7));
    observer.finish();
    assert.deepEqual(observer.usage, { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 });
    const diagnostics = observer.diagnostics();
    assert.equal(diagnostics.eventCount, 3);
    assert.equal(diagnostics.usageEventCount, 2);
    assert.deepEqual(diagnostics.usageLocations, ["choice", "top_level"]);
    assert.deepEqual(diagnostics.usageEvents.map((event) => event.location), ["choice", "top_level"]);
    assert.deepEqual(diagnostics.usageSelection, {
      selectedEventIndex: 2,
      finalEventIndex: 2,
      fallbackReason: null,
    });
    const firstEvent = diagnostics.usageEvents[0];
    assert.ok(firstEvent);
    assert.deepEqual(firstEvent.computed, { input: 7, output: 2, cacheRead: 3, cacheWrite: 0, total: 12 });
    assert.equal(firstEvent.rejectionReason, null);
    assert.deepEqual(diagnostics.finishReasons, ["tool_calls"]);
    assert.equal(diagnostics.responseId, "resp-1");
    assert.equal(diagnostics.done, true);
    assert.equal(diagnostics.malformedEvents, 0);
  });

  it("joins multiline data fields before parsing JSON", () => {
    const observer = new SseUsageObserver();
    observer.push('data: {\ndata: "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}\ndata: }\n\n');
    observer.finish();
    assert.deepEqual(observer.usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
    assert.equal(observer.diagnostics().usageEventCount, 1);
  });

  it("records error frames and malformed events without inventing usage", () => {
    const observer = new SseUsageObserver();
    observer.push('data: {"error":{"code":"upstream_error","type":"server_error","message":"secret prompt must not be logged"}}\n\n');
    observer.push("data: {not-json}\n\n");
    observer.push("data: [DONE]\n\n");
    observer.finish();
    assert.equal(observer.usage, null);
    const diagnostics = observer.diagnostics();
    assert.deepEqual(diagnostics.errorCodes, ["upstream_error"]);
    assert.deepEqual(diagnostics.errorTypes, ["server_error"]);
    assert.equal(diagnostics.malformedEvents, 1);
    assert.equal(diagnostics.done, true);
    assert.equal(JSON.stringify(diagnostics).includes("secret prompt"), false);
  });

  it("does not treat nested or non-standard usage locations as trusted usage", () => {
    const observer = new SseUsageObserver();
    observer.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"data":{"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}}\n\n');
    observer.finish();
    assert.equal(observer.usage, null);
    assert.equal(observer.diagnostics().usageEventCount, 0);
  });
  it("retains bounded numeric usage events without logging arbitrary fields", () => {
    const observer = new SseUsageObserver();
    for (let index = 0; index < 20; index += 1) {
      observer.push(`data: ${JSON.stringify({ usage: { prompt_tokens: index + 1, completion_tokens: 1, total_tokens: index + 3, secret: "private prompt" } })}\n\n`);
    }
    observer.finish();
    const diagnostics = observer.diagnostics();
    assert.equal(diagnostics.usageEventCount, 20);
    assert.equal(diagnostics.usageEvents.length, 16);
    const firstEvent = diagnostics.usageEvents[0];
    assert.ok(firstEvent);
    assert.equal(firstEvent.raw.prompt_tokens, 1);
    assert.equal(firstEvent.rejectionReason, "total_mismatch");
    assert.equal(JSON.stringify(diagnostics).includes("private prompt"), false);
    firstEvent.raw.prompt_tokens = 999;
    assert.equal(observer.diagnostics().usageEvents[0]?.raw.prompt_tokens, 1);
  });

  it("keeps the earlier trusted frame when only a final inconsistent total differs", () => {
    const observer = new SseUsageObserver();
    observer.push('data: {"id":"resp-1","choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1740,"completion_tokens":38,"total_tokens":1778,"reasoning_tokens":1}}\n\n');
    observer.push('data: {"id":"resp-1","choices":[],"usage":{"prompt_tokens":1740,"completion_tokens":38,"total_tokens":1779,"reasoning_tokens":1,"prompt_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},"completion_tokens_details":{"reasoning_tokens":1}}}\n\n');
    observer.push("data: [DONE]\n\n");
    observer.finish();
    assert.deepEqual(observer.usage, { prompt_tokens: 1740, completion_tokens: 38, total_tokens: 1778, reasoning_tokens: 1 });
    const diagnostics = observer.diagnostics();
    assert.deepEqual(diagnostics.usageSelection, {
      selectedEventIndex: 1,
      finalEventIndex: 2,
      fallbackReason: "identical_components_inconsistent_total",
    });
    assert.equal(diagnostics.usageEvents[0]?.rejectionReason, null);
    assert.equal(diagnostics.usageEvents[1]?.rejectionReason, "total_mismatch");
  });

  it("fails closed when an inconsistent final frame changes token components", () => {
    const observer = new SseUsageObserver();
    observer.push('data: {"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n');
    observer.push('data: {"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":14}}\n\n');
    observer.finish();
    assert.deepEqual(observer.usage, { prompt_tokens: 10, completion_tokens: 3, total_tokens: 14 });
    assert.deepEqual(observer.diagnostics().usageSelection, {
      selectedEventIndex: null,
      finalEventIndex: 2,
      fallbackReason: null,
    });
  });

  it("fails closed for invalid final frames that are not a total-only contradiction", () => {
    const observer = new SseUsageObserver();
    observer.push('data: {"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n');
    observer.push('data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n');
    observer.finish();
    assert.deepEqual(observer.usage, { prompt_tokens: 10, completion_tokens: 2 });
    assert.equal(observer.diagnostics().usageSelection.selectedEventIndex, null);
    assert.equal(observer.diagnostics().usageSelection.fallbackReason, null);
  });

  it("prefers a later valid cumulative frame over an earlier valid frame", () => {
    const observer = new SseUsageObserver();
    observer.push('data: {"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n');
    observer.push('data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n');
    observer.finish();
    assert.deepEqual(observer.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    assert.deepEqual(observer.diagnostics().usageSelection, {
      selectedEventIndex: 2,
      finalEventIndex: 2,
      fallbackReason: null,
    });
  });
});
