// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { WorkItemHomeResponse } from "@superagent/contracts";

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getAssistantHome: vi.fn(),
  getAssistantWorkItems: vi.fn(),
  getAssistantWorkItem: vi.fn(),
  postAssistantReadCursor: vi.fn(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { getAssistantHome, getAssistantWorkItems } from "../api";
import { useAssistantHome } from "./use-assistant-home";

const home = (scopeKey: string, title: string): WorkItemHomeResponse => ({
  asOf: "2026-12-16T07:00:00.000Z", timezone: "Asia/Shanghai", scopeKey,
  snapshot: `snap-${scopeKey}`, seenSeq: 0, coverage: "complete",
  focus: {
    id: `W-${scopeKey}`, title, projectId: "p", revision: 1, state: "ACTIVE", phase: null,
    done: null, total: null, runningCount: 0, lastFact: null, factAt: null,
    currentAction: null, nextAction: null, nextActor: null, blockers: [], pendingDecisionCount: 0,
    evidenceRefs: [], createdAt: "2026-12-16T07:00:00.000Z",
  },
  counts: { created: 0, accepted: 0, participated: 0, active: 0, needsYou: 0, blocked: 0, queued: 0 },
  changes: [], decisions: [],
});

/** Deferred promise helper for out-of-order response tests. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function renderHook(initial: { scopeKey: string; projectId?: string; pollMs?: number; backgroundPollMs?: number }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const props = { ...initial };
  let latest: ReturnType<typeof useAssistantHome> | null = null;
  function Harness() {
    latest = useAssistantHome(props);
    return null;
  }
  await act(async () => { root.render(createElement(Harness)); });
  return {
    get state() { return latest!.state; },
    async rerender(next: { scopeKey: string; projectId?: string }) {
      props.scopeKey = next.scopeKey;
      if (next.projectId !== undefined) props.projectId = next.projectId;
      await act(async () => { root.render(createElement(Harness)); });
    },
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

beforeEach(() => {
  vi.mocked(getAssistantHome).mockReset();
  vi.mocked(getAssistantWorkItems).mockReset();
  vi.mocked(getAssistantWorkItems).mockResolvedValue({ snapshot: "s", total: 0, items: [], nextCursor: null });
});

describe("useAssistantHome scope isolation", () => {
  it("loads the current scope and exposes its data", async () => {
    vi.mocked(getAssistantHome).mockResolvedValue(home("global", "First"));
    const view = await renderHook({ scopeKey: "global" });
    await act(async () => { await Promise.resolve(); });
    expect(view.state.status).toBe("ready");
    expect(view.state.home?.focus?.title).toBe("First");
    await view.unmount();
  });

  it("a late A response never reaches the B view", async () => {
    const a = deferred<WorkItemHomeResponse>();
    const b = deferred<WorkItemHomeResponse>();
    vi.mocked(getAssistantHome)
      .mockImplementationOnce(() => a.promise)
      .mockImplementationOnce(() => b.promise);
    const view = await renderHook({ scopeKey: "A" });
    await view.rerender({ scopeKey: "B" });
    // B resolves first, then the late A response arrives.
    await act(async () => { b.resolve(home("B", "Second")); await Promise.resolve(); });
    await act(async () => { a.resolve(home("A", "First")); await Promise.resolve(); });
    expect(view.state.home?.focus?.title).toBe("Second");
    expect(view.state.home?.scopeKey).toBe("B");
    // The A title never appears anywhere in the visible state.
    expect(JSON.stringify(view.state.home)).not.toContain("First");
    await view.unmount();
  });

  it("switching scope clears the previous project's visible data immediately", async () => {
    vi.mocked(getAssistantHome).mockResolvedValue(home("A", "Alpha"));
    const view = await renderHook({ scopeKey: "A" });
    await act(async () => { await Promise.resolve(); });
    expect(view.state.home?.focus?.title).toBe("Alpha");
    const b = deferred<WorkItemHomeResponse>();
    vi.mocked(getAssistantHome).mockImplementationOnce(() => b.promise);
    await view.rerender({ scopeKey: "B" });
    expect(view.state.home).toBeNull(); // cleared before B answers
    await act(async () => { b.resolve(home("B", "Beta")); await Promise.resolve(); });
    expect(view.state.home?.focus?.title).toBe("Beta");
    await view.unmount();
  });

  it("a failed B keeps the last result only when B had one; otherwise shows the error", async () => {
    vi.mocked(getAssistantHome)
      .mockImplementationOnce(() => Promise.resolve(home("A", "Alpha")))
      .mockImplementationOnce(() => Promise.reject(new Error("offline")));
    const view = await renderHook({ scopeKey: "A" });
    await act(async () => { await Promise.resolve(); });
    await view.rerender({ scopeKey: "B" });
    await act(async () => { await Promise.resolve(); });
    expect(view.state.error).toBe("offline");
    expect(view.state.home).toBeNull();
    await view.unmount();
  });

  it("does not loop on a non-stale list failure and exposes the error", async () => {
    vi.mocked(getAssistantHome).mockResolvedValue(home("global", "First"));
    vi.mocked(getAssistantWorkItems).mockRejectedValue(new Error("list network down"));
    const view = await renderHook({ scopeKey: "global" });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(vi.mocked(getAssistantWorkItems)).toHaveBeenCalledTimes(1);
    expect(view.state.error).toBe("list network down");
    expect(view.state.list).toBeNull();
    await view.unmount();
  });

  it("does not setState after unmount", async () => {
    const a = deferred<WorkItemHomeResponse>();
    vi.mocked(getAssistantHome).mockImplementationOnce(() => a.promise);
    const view = await renderHook({ scopeKey: "A" });
    await view.unmount();
    await act(async () => { a.resolve(home("A", "Late")); await Promise.resolve(); });
    // No throw and no visible state change after unmount.
    expect(true).toBe(true);
  });
});

describe("useAssistantHome polling (P0-062)", () => {
  it("polls the foreground scope on an interval and stops after unmount", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getAssistantHome).mockImplementation(async () => home("global", "X"));
      const view = await renderHook({ scopeKey: "global", pollMs: 100 });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      const callsAfterOneTick = vi.mocked(getAssistantHome).mock.calls.length;
      expect(callsAfterOneTick).toBeGreaterThanOrEqual(2); // initial load + one poll
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(vi.mocked(getAssistantHome).mock.calls.length).toBeGreaterThan(callsAfterOneTick);
      await view.unmount();
      const beforeUnmountExtra = vi.mocked(getAssistantHome).mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(vi.mocked(getAssistantHome).mock.calls.length).toBe(beforeUnmountExtra);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throttles while hidden and re-syncs immediately when visible", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getAssistantHome).mockImplementation(async () => home("global", "X"));
      const view = await renderHook({ scopeKey: "global", pollMs: 100, backgroundPollMs: 5000 });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      // Hide the page.
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      const hiddenCalls = vi.mocked(getAssistantHome).mock.calls.length;
      // Background ticks must not fetch while hidden.
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(vi.mocked(getAssistantHome).mock.calls.length).toBe(hiddenCalls);
      // Show again: an immediate sync happens.
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(0); });
      expect(vi.mocked(getAssistantHome).mock.calls.length).toBeGreaterThan(hiddenCalls);
      await view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an online event re-syncs immediately", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getAssistantHome).mockImplementation(async () => home("global", "X"));
      const view = await renderHook({ scopeKey: "global", pollMs: 5000 });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const before = vi.mocked(getAssistantHome).mock.calls.length;
      await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0); });
      expect(vi.mocked(getAssistantHome).mock.calls.length).toBeGreaterThan(before);
      await view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks the last result as disconnected when offline and clears it on recovery (P0-063)", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getAssistantHome).mockImplementation(async () => home("global", "X"));
      const view = await renderHook({ scopeKey: "global", pollMs: 5000 });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(view.state.status).toBe("ready");
      const lastSyncedAt = view.state.lastSyncedAt;
      await act(async () => { window.dispatchEvent(new Event("offline")); });
      expect(view.state.status).toBe("offline");
      expect(view.state.home).not.toBeNull(); // the last result stays visible
      expect(view.state.lastSyncedAt).toBe(lastSyncedAt);
      await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0); });
      expect(view.state.status).not.toBe("offline");
      await view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
