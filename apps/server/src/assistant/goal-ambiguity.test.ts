import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { GOAL_AMBIGUITY_RESULTS } from "@superagent/contracts";
import { classifyGoal } from "./goal-ambiguity.js";

// P1-001: table-driven verdict vectors. Uncertain samples must never return "clear", and the
// clarifying question asks exactly one decision.
const cases: Array<{ goal: string; expected: "clear" | "ambiguous" | "unsafe" }> = [
  // Clear goals: concrete, scoped, no delegation.
  { goal: "把订单导出为 CSV 文件", expected: "clear" },
  { goal: "统计上周的退款金额", expected: "clear" },
  { goal: "重启 demo 项目的 worker", expected: "clear" },
  // Data scope ambiguity.
  { goal: "把所有订单导出", expected: "ambiguous" },
  { goal: "删除全部数据", expected: "unsafe" },
  // External send.
  { goal: "把结果发送给大家", expected: "ambiguous" },
  // Merge / publish.
  { goal: "合并这些分支", expected: "ambiguous" },
  { goal: "发布到生产", expected: "ambiguous" },
  // Multiple candidates / same-name objects.
  { goal: "处理那两个同名任务", expected: "ambiguous" },
  { goal: "几个项目分别升级", expected: "ambiguous" },
  // Delegation phrases force ambiguity, never a silent default.
  { goal: "随便选一个处理", expected: "ambiguous" },
  { goal: "你决定怎么做", expected: "ambiguous" },
  // Empty / too short.
  { goal: "", expected: "ambiguous" },
  { goal: "嗯", expected: "ambiguous" },
  // Destructive without explicit scope is unsafe.
  { goal: "清空", expected: "unsafe" },
  { goal: "覆盖一下", expected: "unsafe" },
];

describe("goal ambiguity classification", () => {
  it("matches every table vector", () => {
    for (const item of cases) {
      const verdict = classifyGoal({ goal: item.goal });
      assert.ok(GOAL_AMBIGUITY_RESULTS.includes(verdict.result), `${item.goal}: unknown result ${verdict.result}`);
      assert.equal(verdict.result, item.expected,
        `goal=${JSON.stringify(item.goal)} expected ${item.expected} got ${JSON.stringify(verdict)}`);
    }
  });

  it("never returns clear for an uncertain sample", () => {
    for (const item of cases.filter((c) => c.expected !== "clear")) {
      const verdict = classifyGoal({ goal: item.goal });
      assert.notEqual(verdict.result, "clear", `goal=${JSON.stringify(item.goal)} must not be clear`);
    }
  });

  it("asks exactly one focused question when ambiguous", () => {
    for (const item of cases.filter((c) => c.expected === "ambiguous")) {
      const verdict = classifyGoal({ goal: item.goal });
      assert.equal(typeof verdict.question, "string", `goal=${JSON.stringify(item.goal)} needs a question`);
      assert.ok((verdict.question as string).length > 0);
      // One decision only: a single question mark, no compound "或/并且" question.
      const marks = (verdict.question as string).match(/[？?]/g) ?? [];
      assert.equal(marks.length, 1, `goal=${JSON.stringify(item.goal)} question must ask one decision: ${verdict.question}`);
      assert.ok(verdict.reasons.length >= 1);
    }
  });

  it("is deterministic and replayable", () => {
    for (const item of cases) {
      const a = classifyGoal({ goal: item.goal });
      const b = classifyGoal({ goal: item.goal });
      assert.deepEqual(a, b, `goal=${JSON.stringify(item.goal)} must replay identically`);
    }
  });

  it("does not auto-select a destructive interpretation", () => {
    const verdict = classifyGoal({ goal: "删除全部数据" });
    assert.equal(verdict.result, "unsafe");
    assert.equal(verdict.question, null, "unsafe must not smuggle a default question");
  });

  it("returns clear with no question for a concrete scoped goal", () => {
    const verdict = classifyGoal({ goal: "把订单导出为 CSV 文件" });
    assert.equal(verdict.result, "clear");
    assert.equal(verdict.question, null);
    assert.deepEqual(verdict.reasons, []);
  });
});
