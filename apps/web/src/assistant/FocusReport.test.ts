// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkItemHomeResponse, WorkItemSummary } from "@superagent/contracts";
import { FocusReport } from "./FocusReport";
import { DecisionList } from "./DecisionList";
import { MetricSummary } from "./MetricSummary";

const summary = (over: Partial<WorkItemSummary> = {}): WorkItemSummary => ({
  id: "W-1", title: "防止重复下单", projectId: "orders", revision: 2, state: "ACTIVE", phase: "VERIFYING",
  done: 2, total: 4, runningCount: 1, lastFact: "候选版本已生成", factAt: "2026-12-16T06:31:00.000Z",
  currentAction: "重测连续点击", nextAction: "通过后独立复核", nextActor: "system",
  blockers: [], pendingDecisionCount: 0, evidenceRefs: ["T-42/event/181"],
  createdAt: "2026-12-16T06:00:00.000Z", ...over,
});

const home = (over: Partial<WorkItemHomeResponse> = {}): WorkItemHomeResponse => ({
  asOf: "2026-12-16T07:00:00.000Z", timezone: "Asia/Shanghai", scopeKey: "project:orders",
  snapshot: "snap", seenSeq: 0, coverage: "complete",
  focus: summary(),
  counts: { created: 2, accepted: 1, participated: 1, active: 1, needsYou: 0, blocked: 0, queued: 0 },
  changes: [], decisions: [], ...over,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function render(node: ComponentType<any>, props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(node, props));
}

describe("FocusReport (P0-056)", () => {
  it("shows the focus fields verbatim", () => {
    const html = render(FocusReport, { home: home() });
    expect(html).toContain("防止重复下单");
    expect(html).toContain("已验收 2/4 步");
    expect(html).toContain("重测连续点击");
    expect(html).toContain("通过后独立复核");
    expect(html).toContain("候选版本已生成");
    expect(html).toContain("处理中");
  });

  it("shows an honest empty state when there is no focus", () => {
    const html = render(FocusReport, { home: home({ focus: null }) });
    expect(html).toContain("还没有任务");
    expect(html).not.toContain("已验收 0/0");
  });

  it("never shows missing fields as 0 or done", () => {
    const html = render(FocusReport, { home: home({ focus: summary({ done: null, total: null, lastFact: null, currentAction: null }) }) });
    expect(html).toContain("尚未核实");
    expect(html).not.toContain("0/0");
  });

  it("renders blockers and the cancellation note as text", () => {
    const html = render(FocusReport, {
      home: home({ focus: summary({ state: "BLOCKED", blockers: ["待整体验收"], note: "已停止后续安排，仍有 1 项在执行" }) }),
    });
    expect(html).toContain("待整体验收");
    expect(html).toContain("仍有 1 项在执行");
    expect(html).toContain("受阻");
  });

  it("renders NEEDS_YOU, QUEUED and ACCEPTED labels", () => {
    expect(render(FocusReport, { home: home({ focus: summary({ state: "NEEDS_YOU" }) }) })).toContain("等你决定");
    expect(render(FocusReport, { home: home({ focus: summary({ state: "QUEUED" }) }) })).toContain("待开始");
    expect(render(FocusReport, { home: home({ focus: summary({ state: "ACCEPTED", done: 4, total: 4 }) }) })).toContain("已验收");
  });
});

describe("DecisionList and MetricSummary (P0-057/058)", () => {
  it("lists real decisions with their kinds", () => {
    const html = render(DecisionList, {
      decisions: [{ decisionId: "D-1", itemId: "W-1", title: "月报是否包含退款订单？", kind: "clarification", at: "2026-12-16T06:00:00.000Z" }],
    });
    expect(html).toContain("月报是否包含退款订单？");
    expect(html).toContain("等你回答");
    expect(html).toContain("1 件等你决定");
  });

  it("renders nothing when there are no decisions", () => {
    expect(render(DecisionList, { decisions: [] })).toBe("");
  });

  it("shows the server counts without recomputing", () => {
    const html = render(MetricSummary, { counts: home().counts });
    expect(html).toContain(">2<");
    expect(html).toContain("新交代");
    expect(html).toContain("已验收");
  });

  it("distinguishes a failed query from a zero", () => {
    const html = render(MetricSummary, { counts: null, failed: true });
    expect(html).toContain("查询失败");
    expect(html).not.toContain(">0<");
  });
});
