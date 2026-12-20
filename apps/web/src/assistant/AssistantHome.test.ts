// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { WorkItemHomeResponse } from "@superagent/contracts";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getAssistantHome: vi.fn(),
    getAssistantWorkItems: vi.fn(),
    getAssistantWorkItem: vi.fn(),
    postAssistantReadCursor: vi.fn(),
    getStopPreview: vi.fn().mockResolvedValue({ itemId: "W-1", revision: 1, projectId: "orders", projectTitle: "Orders", itemTitle: "防止重复下单", undispatchedStepIds: [], inFlightTickets: [], confirmToken: "t", canConfirm: false }),
    confirmStop: vi.fn(),
    getReviewContext: vi.fn().mockResolvedValue({
      itemId: "W-1", revision: 1, tickets: [], defaultTicketId: null, sessions: [], session: null,
      annotations: [], draft: null, description: null, manualOpen: null,
      audit: { entries: [], nextCursor: null, total: 0 },
    }),
    createReviewSession: vi.fn(),
    getReviewAudit: vi.fn(),
    relocateReviewAnnotation: vi.fn(),
    saveFeedbackDraft: vi.fn(),
    submitReviewFeedback: vi.fn(),
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { getAssistantHome, getAssistantWorkItems, getAssistantWorkItem } from "../api";
import { AssistantHome } from "./AssistantHome";

const home = (): WorkItemHomeResponse => ({
  asOf: "2026-12-16T07:00:00.000Z", timezone: "Asia/Shanghai", scopeKey: "global",
  snapshot: "snap", seenSeq: 0, coverage: "complete",
  focus: {
    id: "W-1", title: "防止重复下单", projectId: "orders", revision: 2, state: "ACTIVE", phase: "VERIFYING",
    done: 2, total: 4, runningCount: 1, lastFact: "候选版本已生成", factAt: "2026-12-16T06:31:00.000Z",
    currentAction: "重测连续点击", nextAction: "通过后独立复核", nextActor: "system",
    blockers: [], pendingDecisionCount: 0, evidenceRefs: ["T-42/event/181"],
    createdAt: "2026-12-16T06:00:00.000Z",
  },
  counts: { created: 2, accepted: 1, participated: 1, active: 1, needsYou: 1, blocked: 0, queued: 0 },
  changes: [],
  decisions: [{ decisionId: "D-1", itemId: "W-1", title: "月报是否包含退款订单？", kind: "clarification", at: "2026-12-16T06:00:00.000Z" }],
});

async function renderHome(scopeKey = "global") {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(AssistantHome, { scopeKey })); });
  return {
    container,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

beforeEach(() => {
  vi.mocked(getAssistantHome).mockReset();
  vi.mocked(getAssistantWorkItems).mockReset();
  vi.mocked(getAssistantWorkItem).mockReset();
  vi.mocked(getAssistantHome).mockResolvedValue(home());
  vi.mocked(getAssistantWorkItems).mockResolvedValue({ snapshot: "s", total: 1, items: [{
    id: "W-1", title: "防止重复下单", projectId: "orders", revision: 2, state: "ACTIVE", phase: null,
    done: 2, total: 4, runningCount: 1, lastFact: null, factAt: null, currentAction: null, nextAction: null,
    nextActor: null, blockers: [], pendingDecisionCount: 0, evidenceRefs: [], createdAt: "2026-12-16T06:00:00.000Z",
  }], nextCursor: null });
});

describe("AssistantHome accessibility and keyboard (P0-064)", () => {
  it("exposes labeled sections, status live region and dialog semantics", async () => {
    const view = await renderHome();
    await act(async () => { await Promise.resolve(); });
    const html = view.container.innerHTML;
    expect(html).toContain('aria-label="助理首页"');
    expect(html).toContain('aria-label="当前焦点"');
    expect(html).toContain('aria-label="期间统计"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("防止重复下单");
    expect(html).toContain("已验收 2/4 步");
    expect(html).toContain("月报是否包含退款订单？");
    await view.unmount();
  });

  it("opens the detail drawer from the focus card and closes it with Escape", async () => {
    vi.mocked(getAssistantWorkItem).mockResolvedValue({
      item: {
        id: "W-1", title: "防止重复下单", projectId: "orders", revision: 2, state: "ACTIVE", phase: null,
        done: 2, total: 4, runningCount: 1, lastFact: null, factAt: null, currentAction: null, nextAction: null,
        nextActor: null, blockers: [], pendingDecisionCount: 0, evidenceRefs: [], createdAt: "2026-12-16T06:00:00.000Z",
      },
      originalRequest: "只修重复提交",
      revision: { revision: 2, goal: "g", acceptance: [], createdAt: "2026-12-16T06:00:00.000Z", changeReason: null },
      steps: [], activities: [], evidence: [], nextCursor: null,
    });
    const view = await renderHome();
    await act(async () => { await Promise.resolve(); });
    // Click the focus card's detail button.
    const detailButton = [...view.container.querySelectorAll("button")].find((b) => b.textContent === "详情");
    expect(detailButton).toBeDefined();
    await act(async () => { detailButton!.click(); await vi.waitFor(() => {}); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(view.container.innerHTML).toContain('aria-label="目标详情与依据"');
    expect(view.container.innerHTML).toContain("只修重复提交");
    // Escape closes it.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(view.container.innerHTML).not.toContain('aria-label="目标详情与依据"');
    await view.unmount();
  });

  it("never uses color as the only state signal", async () => {
    const view = await renderHome();
    await act(async () => { await Promise.resolve(); });
    // State labels are text, not only a colored dot.
    expect(view.container.textContent).toContain("处理中");
    await view.unmount();
  });

  it("keeps the last truthful home visible while offline or refreshing", async () => {
    const view = await renderHome();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    expect(view.container.textContent).toContain("连接中断");
    expect(view.container.textContent).toContain("防止重复下单");
    expect(view.container.textContent).toContain("已验收 2/4 步");
    await view.unmount();
  });
});
