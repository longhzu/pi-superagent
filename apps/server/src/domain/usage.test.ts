import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { evaluateRepairRound, inspectUsage, normalizeUsage, RepairTracker } from "./usage.js";

describe("trusted usage normalization", () => {
  it("normalizes Pi and OpenAI usage without double-counting cache", () => {
    assert.deepEqual(normalizeUsage({ input: 10, output: 4, cacheRead: 2, cacheWrite: 1, totalTokens: 17 }), { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, total: 17 });
    assert.deepEqual(normalizeUsage({ prompt_tokens: 13, completion_tokens: 4, total_tokens: 17, prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 } }), { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, total: 17 });
  });
  it("normalizes DeepSeek and Kimi cache-read fields with OpenAI details precedence", () => {
    assert.deepEqual(normalizeUsage({ prompt_tokens: 13, completion_tokens: 4, total_tokens: 17, prompt_cache_hit_tokens: 3 }), { input: 10, output: 4, cacheRead: 3, cacheWrite: 0, total: 17 });
    assert.deepEqual(normalizeUsage({ prompt_tokens: 13, completion_tokens: 4, total_tokens: 17, cached_tokens: 3 }), { input: 10, output: 4, cacheRead: 3, cacheWrite: 0, total: 17 });
    assert.deepEqual(normalizeUsage({ prompt_tokens: 13, completion_tokens: 4, total_tokens: 17, prompt_cache_hit_tokens: 9, cached_tokens: 8, prompt_tokens_details: { cached_tokens: 3 } }), { input: 10, output: 4, cacheRead: 3, cacheWrite: 0, total: 17 });
  });
  it("normalizes Codex raw usage without double-counting cached or reasoning tokens", () => {
    const result = inspectUsage({
      inputTokens: 12840,
      cachedInputTokens: 12544,
      outputTokens: 53,
      reasoningOutputTokens: 41,
    });
    assert.deepEqual(result.usage, {
      input: 296,
      output: 53,
      cacheRead: 12544,
      cacheWrite: 0,
      total: 12893,
    });
    assert.equal(result.diagnostics.format, "codex");
    assert.deepEqual(result.diagnostics.computed, {
      input: 296,
      output: 53,
      cacheRead: 12544,
      cacheWrite: 0,
      total: 12893,
    });
    assert.equal(result.diagnostics.rejectionReason, null);
  });
  it("rejects missing, zero and contradictory usage", () => {
    for (const value of [null, {}, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 9 }, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } }, { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, prompt_cache_hit_tokens: 3 }, { inputTokens: 10, cachedInputTokens: 11, outputTokens: 2, reasoningOutputTokens: 0 }, { inputTokens: 10, cachedInputTokens: 2, outputTokens: 2, reasoningOutputTokens: 3 }]) {
      assert.equal(normalizeUsage(value), null);
    }
    assert.equal(
      inspectUsage({ inputTokens: 10, cachedInputTokens: 2, outputTokens: 2, reasoningOutputTokens: 3 }).diagnostics.rejectionReason,
      "invalid_fields:reasoningOutputTokens",
    );
  });
  it("explains rejection using only whitelisted numeric diagnostics", () => {
    const result = inspectUsage({
      prompt_tokens: 20, completion_tokens: 5, total_tokens: 30,
      prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2, secret: "private prompt" },
      completion_tokens_details: { reasoning_tokens: 4 },
      cost: { total: 123 }, authorization: "Bearer private-token",
    });
    assert.equal(result.usage, null);
    assert.equal(result.diagnostics.format, "openai");
    assert.equal(result.diagnostics.rejectionReason, "total_mismatch");
    assert.deepEqual(result.diagnostics.computed, { input: 15, output: 5, cacheRead: 3, cacheWrite: 2, total: 30 });
    assert.equal(result.diagnostics.raw["prompt_tokens_details.cached_tokens"], 3);
    assert.equal(result.diagnostics.raw["completion_tokens_details.reasoning_tokens"], 4);
    assert.equal(JSON.stringify(result.diagnostics).includes("private"), false);
    assert.equal(inspectUsage({ input: 1, output: 1, totalTokens: 3 }).diagnostics.rejectionReason, "total_mismatch");
    assert.equal(inspectUsage({ prompt_tokens: 1 }).diagnostics.rejectionReason, "invalid_fields:output,total");
    assert.equal(inspectUsage(null).diagnostics.rejectionReason, "usage_not_object");
  });
  it("pauses after two identical failures without progress", () => {
    const tracker = new RepairTracker();
    assert.equal(tracker.evaluate(1, "Error at line 12", "tree-a").allowRepair, true);
    assert.equal(tracker.evaluate(2, "Error at line 12", "tree-a").allowRepair, false);
  });
  it("permits the initial failure plus five repairs but never a sixth repair", () => {
    for (let round = 0; round < 5; round++) {
      const result = evaluateRepairRound({ round, error: `failure ${round}`, progressDigest: `progress-${round}`, previous: null, maxRounds: 5 });
      assert.equal(result.allowRepair, true, `round ${round}`);
    }
    const exhausted = evaluateRepairRound({ round: 5, error: "failure 5", progressDigest: "progress-5", previous: null, maxRounds: 5 });
    assert.equal(exhausted.allowRepair, false);
    assert.match(exhausted.reason!, /after 5 repair rounds/);
  });
  it("stops on the second identical failure only when no progress dimension changed", () => {
    const previous = { failureSignature: "error at line <n>", progressDigest: "same-tree-and-checks" };
    assert.equal(evaluateRepairRound({ round: 1, error: "Error at line 12", progressDigest: "same-tree-and-checks", previous, maxRounds: 5 }).allowRepair, false);
    assert.equal(evaluateRepairRound({ round: 1, error: "Error at line 12", progressDigest: "changed-tree", previous, maxRounds: 5 }).allowRepair, true);
  });
});
