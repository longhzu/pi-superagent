// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { StopPreview } from "@superagent/contracts";

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getStopPreview: vi.fn(),
  confirmStop: vi.fn(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ApiError, confirmStop, getStopPreview } from "../api";
import { StopPanel } from "./StopPanel";

const preview = (): StopPreview => ({
  itemId: "W-1", revision: 2, projectId: "demo", projectTitle: "Demo", itemTitle: "防止重复下单",
  undispatchedStepIds: ["s-3", "s-4"],
  inFlightTickets: [
    { ticketId: "T-1", title: "第一步", state: "RUNNING", externalRisk: false },
    { ticketId: "T-2", title: "第二步", state: "VERIFYING", externalRisk: true },
  ],
  confirmToken: "tok-1",
  canConfirm: true,
});

async function renderPanel(itemId = "W-1") {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(StopPanel, { itemId })); });
  return {
    container,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

beforeEach(() => {
  vi.mocked(getStopPreview).mockReset();
  vi.mocked(confirmStop).mockReset();
  vi.mocked(getStopPreview).mockResolvedValue(preview());
});

describe("StopPanel (P1-011)", () => {
  it("shows the server preview and does not pre-check in-flight tickets", async () => {
    const { container, unmount } = await renderPanel();
    expect(container.textContent).toContain("防止重复下单");
    expect(container.textContent).toContain("T-1");
    expect(container.textContent).toContain("T-2");
    // The confirm button is disabled until an explicit scope is chosen.
    const button = container.querySelector("button:not(.icon-button)") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // No radio is checked by default.
    const radios = [...container.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(radios.every((r) => !r.checked)).toBe(true);
    await unmount();
  });

  it("enables confirmation only after an explicit scope choice and submits the bound set", async () => {
    vi.mocked(confirmStop).mockResolvedValue({
      execution: { ok: true, stillRunning: 0, fullyCancelled: true, cancelledSteps: 2, reason: null },
      outcomes: [{ ticketId: "T-1", result: "stopped", note: null }, { ticketId: "T-2", result: "stopped", note: null }],
    });
    const { container, unmount } = await renderPanel();
    const radios = [...container.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    await act(async () => { radios[1]!.click(); });
    const button = container.querySelector("button:not(.icon-button)") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); });
    expect(confirmStop).toHaveBeenCalledWith("W-1", {
      revision: 2, mode: "stopIncludingInFlight", ticketIds: ["T-1", "T-2"], confirmToken: "tok-1",
    });
    // Result text, not colour, carries the outcome.
    expect(container.textContent).toContain("全部已停止");
    expect(container.textContent).toContain("已停止");
    await unmount();
  });

  it("does not show all-stopped until the server proves it", async () => {
    vi.mocked(confirmStop).mockResolvedValue({
      execution: { ok: true, stillRunning: 1, fullyCancelled: false, cancelledSteps: 2, reason: null },
      outcomes: [{ ticketId: "T-1", result: "stopped", note: null }, { ticketId: "T-2", result: "processing", note: null }],
    });
    const { container, unmount } = await renderPanel();
    const radios = [...container.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    await act(async () => { radios[1]!.click(); });
    const button = container.querySelector("button:not(.icon-button)") as HTMLButtonElement;
    await act(async () => { button.click(); });
    expect(container.textContent).not.toContain("全部已停止");
    expect(container.textContent).toContain("仍有 1 项在执行");
    expect(container.textContent).toContain("停止中");
    await unmount();
  });

  it("re-confirms when the server reports a stale set", async () => {
    const fresh = { ...preview(), confirmToken: "tok-2", inFlightTickets: [
      { ticketId: "T-3", title: "新增任务", state: "RUNNING", externalRisk: false },
    ] };
    vi.mocked(confirmStop).mockRejectedValue(
      new ApiError("preview changed", 409, "STOP_CONFIRMATION_STALE", { preview: fresh }),
    );
    const { container, unmount } = await renderPanel();
    const radios = [...container.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    await act(async () => { radios[0]!.click(); });
    const button = container.querySelector("button:not(.icon-button)") as HTMLButtonElement;
    await act(async () => { button.click(); });
    // The 409 carries the new server preview and the scope choice is cleared.
    expect(getStopPreview).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("T-3");
    expect(container.textContent).not.toContain("T-1");
    expect(container.textContent).toContain("任务修订或在途工单集合已经变化，已载入最新预览，请重新选择停止范围。");
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    const after = [...container.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(after.every((r) => !r.checked)).toBe(true);
    await unmount();
  });

  it("binds the exact previewed in-flight set for further-dispatch stops too", async () => {
    vi.mocked(confirmStop).mockResolvedValue({
      execution: { ok: true, stillRunning: 2, fullyCancelled: false, cancelledSteps: 2, reason: null },
      outcomes: [],
    });
    const { container, unmount } = await renderPanel();
    const radios = [...container.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    await act(async () => { radios[0]!.click(); });
    const button = container.querySelector("button:not(.icon-button)") as HTMLButtonElement;
    await act(async () => { button.click(); });
    expect(confirmStop).toHaveBeenCalledWith("W-1", {
      revision: 2, mode: "stopFurtherDispatch", ticketIds: ["T-1", "T-2"], confirmToken: "tok-1",
    });
    await unmount();
  });

  it("shows a loading state and an error state", async () => {
    vi.mocked(getStopPreview).mockRejectedValueOnce(new Error("network down"));
    const { container, unmount } = await renderPanel();
    expect(container.textContent).toContain("停止预览加载失败");
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    await unmount();
  });
});
