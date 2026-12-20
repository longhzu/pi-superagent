import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { classifyProgressIntent } from "./progress-intent.js";

describe("progress intent classification", () => {
  it("classifies Chinese progress synonyms", () => {
    assert.equal(classifyProgressIntent("进度如何").kind, "needsTarget");
    assert.equal(classifyProgressIntent("做到哪了").kind, "needsTarget");
    assert.equal(classifyProgressIntent("「防止重复下单」进度如何").kind, "progress");
    // Without an explicit target marker the classification stays conservative (needsTarget).
    assert.equal(classifyProgressIntent("防止重复下单 进展怎么样了").kind, "needsTarget");
    assert.equal(classifyProgressIntent("目标 防止重复下单 进展怎么样了").kind, "progress");
  });

  it("classifies today / last-week history questions", () => {
    const today = classifyProgressIntent("今天做了什么");
    assert.equal(today.kind, "today");
    assert.equal(today.period, "today");
    const lastWeek = classifyProgressIntent("上周完成了哪些");
    assert.equal(lastWeek.kind, "lastWeek");
    assert.equal(lastWeek.period, "lastWeek");
    assert.equal(classifyProgressIntent("本周做了哪些").period, "week");
    assert.equal(classifyProgressIntent("本月完成了什么").period, "month");
  });

  it("classifies explicit target history queries", () => {
    const result = classifyProgressIntent("查一下「月报含退款」的历史");
    assert.equal(result.kind, "itemHistory");
    assert.equal(result.target, "月报含退款");
    const byMarker = classifyProgressIntent("目标 防止重复下单 的历史记录");
    assert.equal(byMarker.kind, "itemHistory");
    assert.equal(byMarker.target, "防止重复下单");
  });

  it("flags mixed query + execution instead of swallowing the execution", () => {
    const mixed = classifyProgressIntent("查一下进度然后取消剩下的工单");
    assert.equal(mixed.kind, "needsTarget");
    assert.equal(mixed.mixedExecution, true);
    const executionOnly = classifyProgressIntent("取消这个工单");
    assert.equal(executionOnly.kind, "notProgress");
    assert.equal(executionOnly.mixedExecution, true);
  });

  it("never treats plain confirmation words as approvals", () => {
    for (const word of ["好", "好的", "可以", "行", "嗯", "ok", "OK", "继续", "确认", "同意"]) {
      assert.equal(classifyProgressIntent(word).kind, "notProgress", `${word} must not become a query`);
    }
  });

  it("falls back to plain chat for greetings and negatives", () => {
    assert.equal(classifyProgressIntent("你好").kind, "notProgress");
    assert.equal(classifyProgressIntent("今天天气不错").kind, "notProgress");
    assert.equal(classifyProgressIntent("没什么事").kind, "notProgress");
    assert.equal(classifyProgressIntent("").kind, "notProgress");
    assert.equal(classifyProgressIntent("   ").kind, "notProgress");
  });

  it("every output carries a reason", () => {
    for (const text of ["进度", "今天做了什么", "上周完成了哪些", "查历史", "取消", "你好", ""]) {
      assert.ok(classifyProgressIntent(text).reason.length > 0, `missing reason for: ${text}`);
    }
  });
});
