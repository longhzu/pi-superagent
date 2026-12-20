// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    listAssistantSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    getProjectBrief: vi.fn().mockResolvedValue({ brief: { projectId: null, generatedAt: "2026-12-16T07:00:00.000Z", activeTickets: [], awaitingConfirmation: 0, needsClarification: 0, pendingActions: [], recentCheckRuns: [], recentReviews: [], delivered: [], policy: [], openIncidents: [] } }),
    listAssistantMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getAssistantStats: vi.fn().mockResolvedValue({ stats: { generatedAt: "2026-12-16T07:00:00.000Z", projectId: null, tickets: { total: 0, byState: {}, active: 0, delivered: 0, failed: 0, createdLast7Days: 0, deliveredLast7Days: 0 }, plans: { total: 0, active: 0, completed: 0, failed: 0, cancelled: 0, stepsByStatus: {} }, assistant: { sessions: 0, messages: 0, userMessages: 0, callsToday: 0, callsLast7Days: 0, tokensToday: 0, tokensLast7Days: 0 }, byProject: [] } }),
    listAssistantPlans: vi.fn().mockResolvedValue({ plans: [] }),
    getAssistantHome: vi.fn().mockResolvedValue({
      asOf: "2026-12-16T07:00:00.000Z", timezone: "Asia/Shanghai", scopeKey: "global",
      snapshot: "snap", seenSeq: 0, coverage: "complete", focus: null,
      counts: { created: 0, accepted: 0, participated: 0, active: 0, needsYou: 0, blocked: 0, queued: 0 },
      changes: [], decisions: [],
    }),
    getAssistantWorkItems: vi.fn().mockResolvedValue({ snapshot: "s", total: 0, items: [], nextCursor: null }),
    getAssistantWorkItem: vi.fn(),
    postAssistantReadCursor: vi.fn(),
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { AssistantPage } from "./App";

const projects = [{
  id: "demo", name: "Demo", sourcePath: "/tmp/demo", policyVersion: "v1", allowedRoots: ["src"],
  commands: [], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
}];

async function renderPage(props: { enabled: boolean; orchestratorEnabled: boolean; assistantHomeV2?: boolean }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(AssistantPage, {
      enabled: props.enabled, orchestratorEnabled: props.orchestratorEnabled,
      ...(props.assistantHomeV2 !== undefined ? { assistantHomeV2: props.assistantHomeV2 } : {}),
      actor: "Administrator", projects, onSelect: () => {},
    }));
  });
  await act(async () => { await Promise.resolve(); });
  return {
    container,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

beforeEach(() => { vi.clearAllMocks(); });

describe("AssistantPage flag fallback (P0-055/066)", () => {
  it("the master flag off shows the old one-line page and no chat box", async () => {
    const view = await renderPage({ enabled: false, orchestratorEnabled: false, assistantHomeV2: true });
    expect(view.container.textContent).toContain("助理功能未开启");
    expect(view.container.querySelector("textarea")).toBeNull();
    expect(view.container.innerHTML).not.toContain("助理汇报");
    await view.unmount();
  });

  it("home v2 off keeps the old report and chat skeleton", async () => {
    const view = await renderPage({ enabled: true, orchestratorEnabled: true, assistantHomeV2: false });
    expect(view.container.textContent).toContain("助理汇报");
    expect(view.container.textContent).toContain("常驻首页");
    expect(view.container.querySelector("textarea")).not.toBeNull();
    expect(view.container.textContent).toContain("会话列表");
    await view.unmount();
  });

  it("home v2 on mounts the new home in place and keeps the chat skeleton", async () => {
    const view = await renderPage({ enabled: true, orchestratorEnabled: true, assistantHomeV2: true });
    expect(view.container.getAttribute("aria-label") !== null || view.container.innerHTML.includes("助理首页")).toBe(true);
    expect(view.container.textContent).toContain("助理汇报");
    // The conversation skeleton stays: session list, input box and plan section.
    expect(view.container.textContent).toContain("会话列表");
    expect(view.container.querySelector("textarea")).not.toBeNull();
    expect(view.container.textContent).toContain("计划");
    await view.unmount();
  });
});
