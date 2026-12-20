// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { ReviewDescription } from "@superagent/contracts";
import { ManualOpenPanel } from "./ManualOpenPanel";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const description = (): ReviewDescription => ({
  projectId: "demo", itemId: "W-1", ticketId: "T-1", hostId: "host-1", workspaceId: "我的 工作区",
  baseCommit: "c".repeat(40), finalHead: "a".repeat(40), finalTree: "b".repeat(40), candidateKind: "committed",
  files: [{ path: "src/a.txt", lineStart: 1, lineEnd: 5 }],
});

async function renderPanel(onBack?: () => void) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(ManualOpenPanel, { description: description(), ...(onBack ? { onBack } : {}) })); });
  return {
    container,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

describe("ManualOpenPanel (P2-006)", () => {
  it("shows the read-only description, steps and a safe directory reference", async () => {
    const { container, unmount } = await renderPanel();
    expect(container.textContent).toContain("手动打开审阅");
    expect(container.textContent).toContain("T-1");
    expect(container.textContent).toContain("我的 工作区");
    // The browser never runs a local command: no shell execution surface.
    expect(container.querySelectorAll("input, textarea").length).toBe(0);
    await unmount();
  });

  it("offers a copy button and a back-to-evidence button", async () => {
    let back = 0;
    const { container, unmount } = await renderPanel(() => { back += 1; });
    const buttons = [...container.querySelectorAll("button")];
    const copyButton = buttons.find((b) => b.textContent?.includes("复制"));
    const backButton = buttons.find((b) => b.textContent?.includes("回到"));
    expect(copyButton).toBeDefined();
    expect(backButton).toBeDefined();
    await act(async () => { backButton!.click(); });
    expect(back).toBe(1);
    await unmount();
  });

  it("shows no secret in the panel", async () => {
    const { container, unmount } = await renderPanel();
    expect(container.textContent).not.toMatch(/secret|password|api[_-]?key/i);
    await unmount();
  });
});
