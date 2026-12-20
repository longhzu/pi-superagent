// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type {
  FeedbackDraftEntry,
  ReviewAuditPage,
  ReviewContext,
} from "../api";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getReviewContext: vi.fn(),
    createReviewSession: vi.fn(),
    saveFeedbackDraft: vi.fn(),
    submitReviewFeedback: vi.fn(),
    importReviewAnnotation: vi.fn(),
    relocateReviewAnnotation: vi.fn(),
    getReviewAudit: vi.fn(),
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import {
  ApiError,
  createReviewSession,
  getReviewAudit,
  getReviewContext,
  importReviewAnnotation,
  relocateReviewAnnotation,
  saveFeedbackDraft,
  submitReviewFeedback,
} from "../api";
import {
  mergeLocalFeedbackEntries,
  parseAnnotationImportDrafts,
  ReviewFeedbackPanel,
} from "./ReviewFeedbackPanel";

const CANDIDATE = "a".repeat(40);
const NOW = "2026-12-20T01:00:00.000Z";

const legacyEntries = (): FeedbackDraftEntry[] => [
  { noteId: "N-1", version: 1, body: "tighten this check", source: "arca-manual", included: true, staleReason: null },
  { noteId: "N-2", version: 2, body: "old anchor", source: "arca-import", included: true, staleReason: "context_lost" },
];

function reviewContext(overrides: Partial<ReviewContext> = {}): ReviewContext {
  const session = {
    id: "RVS-1",
    itemId: "W-1",
    ticketId: "T-1",
    projectId: "demo",
    actor: "Administrator",
    hostId: "host-demo",
    workspaceId: "ws-demo",
    baseCommit: "0".repeat(40),
    finalHead: CANDIDATE,
    finalTree: "b".repeat(40),
    candidateKey: CANDIDATE,
    candidateKind: "committed" as const,
    baseTree: null,
    workspaceFingerprint: null,
    files: ["src/a.ts"],
    descriptionVersion: 1,
    status: "current" as const,
    createdAt: NOW,
  };
  const audit: ReviewAuditPage = {
    entries: [
      {
        key: "import:A-1", kind: "annotation_imported", itemId: "W-1", projectId: "demo",
        ticketId: "T-1", noteId: "N-1", candidate: CANDIDATE, actor: "Administrator",
        at: NOW, reason: null,
      },
    ],
    nextCursor: null,
    total: 1,
  };
  return {
    itemId: "W-1",
    revision: 2,
    tickets: [{ ticketId: "T-1", state: "DELIVERED", role: "step", attempt: 1 }],
    defaultTicketId: "T-1",
    sessions: [session],
    session,
    annotations: [
      {
        id: "A-1", noteId: "N-1", version: 1, ticketId: "T-1", candidate: CANDIDATE,
        file: "src/a.ts", lineStart: 10, lineEnd: 10, body: "tighten this check",
        source: "arca-manual", createdAt: NOW, staleReason: null, relocation: null,
      },
      {
        id: "A-2", noteId: "N-2", version: 2, ticketId: "T-1", candidate: "c".repeat(40),
        file: "src/a.ts", lineStart: 4, lineEnd: 4, body: "old anchor",
        source: "arca-import", createdAt: NOW,
        staleReason: "content_shifted",
        relocation: {
          relocatedLineStart: 25, relocatedLineEnd: 27,
          reason: "content_shifted", multipleCandidates: false,
        },
      },
    ],
    draft: null,
    description: null,
    manualOpen: null,
    audit,
    ...overrides,
  };
}

function noSessionContext(): ReviewContext {
  return reviewContext({
    sessions: [],
    session: null,
    annotations: [],
    draft: null,
    description: null,
    manualOpen: null,
    audit: { entries: [], nextCursor: null, total: 0 },
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderPanel(initial: FeedbackDraftEntry[], onSave?: (entries: FeedbackDraftEntry[]) => void) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(ReviewFeedbackPanel, {
      itemId: "W-1",
      candidate: CANDIDATE,
      initialEntries: initial,
      ...(onSave ? { onSave } : {}),
    }));
  });
  return {
    container,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

async function renderLive(props: {
  onOpenTicket?: (ticketId: string) => void;
  onSubmitted?: (result: Awaited<ReturnType<typeof submitReviewFeedback>>["result"]) => void;
} = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(ReviewFeedbackPanel, { itemId: "W-1", ...props }));
    await Promise.resolve();
    await Promise.resolve();
  });
  return {
    container,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.includes(text));
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

async function setTextarea(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.mocked(getReviewContext).mockReset();
  vi.mocked(createReviewSession).mockReset();
  vi.mocked(saveFeedbackDraft).mockReset();
  vi.mocked(submitReviewFeedback).mockReset();
  vi.mocked(importReviewAnnotation).mockReset();
  vi.mocked(relocateReviewAnnotation).mockReset();
  vi.mocked(getReviewAudit).mockReset();
  vi.mocked(getReviewContext).mockResolvedValue(reviewContext());
  vi.mocked(saveFeedbackDraft).mockImplementation(async (input) => ({
    draft: {
      id: "FBD-1",
      itemId: input.itemId,
      projectId: "demo",
      actor: "Administrator",
      candidate: input.candidate ?? CANDIDATE,
      entries: input.entries.map((entry) => ({ ...entry })),
      createdAt: NOW,
      updatedAt: NOW,
    },
  }));
  vi.mocked(importReviewAnnotation).mockResolvedValue({
    import: { ok: true, reason: null, id: "ANN-3", duplicate: false },
  });
});

describe("ReviewFeedbackPanel presentation mode (P2-010)", () => {
  it("shows imported annotations with their source, version and stale reason", async () => {
    const { container, unmount } = await renderPanel(legacyEntries());
    expect(container.textContent).toContain("N-1");
    expect(container.textContent).toContain("arca-manual");
    expect(container.textContent).toContain("陈旧");
    expect(container.textContent).toContain("上下文丢失");
    await unmount();
  });

  it("shows an empty state when there are no annotations", async () => {
    const { container, unmount } = await renderPanel([]);
    expect(container.textContent).toContain("还没有导入的批注");
    await unmount();
  });

  it("excludes and re-includes an entry without auto-sending", async () => {
    const onSave = vi.fn();
    const { container, unmount } = await renderPanel(legacyEntries(), onSave);
    const checkbox = container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[0]!;
    await act(async () => { checkbox.click(); });
    expect(container.querySelectorAll("li.excluded").length).toBe(1);
    expect(onSave).not.toHaveBeenCalled();
    const saveButton = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("保存"));
    await act(async () => { saveButton!.click(); });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("草稿已保存");
    await unmount();
  });

  it("editing preserves the source and bumps the version", async () => {
    let saved: FeedbackDraftEntry[] | null = null;
    const { container, unmount } = await renderPanel(legacyEntries(), (next) => { saved = next; });
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await setTextarea(textarea, "edited body");
    const saveButton = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("保存"));
    await act(async () => { saveButton!.click(); });
    expect(saved).not.toBeNull();
    const edited = saved!.find((entry) => entry.noteId === "N-1")!;
    expect(edited.body).toBe("edited body");
    expect(edited.version).toBe(2);
    expect(edited.source).toBe("arca-manual");
    await unmount();
  });

  it("never reports saved when no save handler is connected or the save fails", async () => {
    const preview = await renderPanel(legacyEntries());
    const previewTextarea = preview.container.querySelector<HTMLTextAreaElement>("textarea")!;
    await setTextarea(previewTextarea, "unsaved preview edit");
    await act(async () => {
      [...preview.container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("保存"))!
        .click();
    });
    expect(preview.container.textContent).toContain("只读预览");
    expect(preview.container.textContent).not.toContain("草稿已保存");
    expect(preview.container.textContent).toContain("有未保存的修改");
    expect(previewTextarea.value).toBe("unsaved preview edit");
    await preview.unmount();

    const failed = await renderPanel(legacyEntries(), async () => {
      throw new Error("disk denied");
    });
    const failedTextarea = failed.container.querySelector<HTMLTextAreaElement>("textarea")!;
    await setTextarea(failedTextarea, "unsaved failed edit");
    await act(async () => {
      [...failed.container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("保存"))!
        .click();
      await Promise.resolve();
    });
    expect(failed.container.textContent).toContain("草稿保存失败");
    expect(failed.container.textContent).toContain("disk denied");
    expect(failed.container.textContent).not.toContain("草稿已保存");
    expect(failed.container.textContent).toContain("有未保存的修改");
    expect(failedTextarea.value).toBe("unsaved failed edit");
    await failed.unmount();
  });
});

describe("annotation draft import parsing", () => {
  const pastedDraft = {
    noteId: "N-3",
    version: 1,
    ticketId: "T-1",
    candidate: CANDIDATE,
    file: "src/a.ts",
    lineRange: { start: 3, end: 4 },
    body: "Please cover the null branch.",
    source: "arca-manual",
    createdAt: "2026-12-20T09:00:00+08:00",
  };

  it("accepts an Arca draft and strips session-bound ticket and candidate metadata", () => {
    expect(parseAnnotationImportDrafts(JSON.stringify(pastedDraft), {
      ticketId: "T-1",
      candidate: CANDIDATE,
    })).toEqual([{
      noteId: "N-3",
      version: 1,
      file: "src/a.ts",
      lineRange: { start: 3, end: 4 },
      body: "Please cover the null branch.",
      source: "arca-manual",
      createdAt: "2026-12-20T01:00:00.000Z",
    }]);
  });

  it("rejects a pasted draft that targets another ticket or candidate", () => {
    expect(() => parseAnnotationImportDrafts(JSON.stringify({
      ...pastedDraft,
      candidate: "c".repeat(40),
    }), { ticketId: "T-1", candidate: CANDIDATE }))
      .toThrow(/历史版本/);
    expect(() => parseAnnotationImportDrafts(JSON.stringify({
      ...pastedDraft,
      ticketId: "T-2",
    }), { ticketId: "T-1", candidate: CANDIDATE }))
      .toThrow(/其他审阅工单/);
  });
});

describe("annotation import refresh merging", () => {
  it("preserves unsaved local text while refreshed annotation state stays authoritative", () => {
    const merged = mergeLocalFeedbackEntries(
      [{
        noteId: "N-1", version: 2, body: "server draft", source: "arca-manual",
        included: false, staleReason: "content_shifted",
      }],
      [{
        noteId: "N-1", version: 4, body: "unsaved local edit", source: "arca-manual",
        included: true, staleReason: null,
      }],
    );
    expect(merged).toEqual([{
      noteId: "N-1", version: 4, body: "unsaved local edit", source: "arca-manual",
      included: false, staleReason: "content_shifted",
    }]);
  });
});

describe("ReviewFeedbackPanel live wiring (P2-010..012)", () => {
  it("loads the scoped review context with a GET and never writes on mount", async () => {
    const { container, unmount } = await renderLive();
    await flush();
    expect(getReviewContext).toHaveBeenCalledWith("W-1", {});
    expect(container.textContent).toContain("RVS-1");
    expect(container.textContent).toContain("N-1");
    expect(container.textContent).toContain("内容已移动");
    expect(container.textContent).toContain("导入原始批注");
    const staleCheckbox = container.querySelector<HTMLInputElement>('input[aria-label="包含 N-2"]')!;
    expect(staleCheckbox.checked).toBe(false);
    expect(staleCheckbox.disabled).toBe(true);
    expect(createReviewSession).not.toHaveBeenCalled();
    expect(importReviewAnnotation).not.toHaveBeenCalled();
    expect(saveFeedbackDraft).not.toHaveBeenCalled();
    expect(submitReviewFeedback).not.toHaveBeenCalled();
    expect(relocateReviewAnnotation).not.toHaveBeenCalled();
    await unmount();
  });

  it("creates a review session only after the explicit button and reloads its context", async () => {
    const base = noSessionContext();
    vi.mocked(getReviewContext)
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(reviewContext());
    vi.mocked(createReviewSession).mockResolvedValue({ session: reviewContext().session!, duplicate: false });
    const { container, unmount } = await renderLive();
    await flush();
    expect(createReviewSession).not.toHaveBeenCalled();
    const start = findButton(container, "开始审阅");
    await act(async () => { start.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(createReviewSession).toHaveBeenCalledWith("W-1", "T-1");
    expect(getReviewContext).toHaveBeenLastCalledWith("W-1", { sessionId: "RVS-1" });
    expect(container.textContent).toContain("审阅会话 RVS-1");
    expect(container.textContent).toContain("N-1");
    await unmount();
  });

  it("saves edited inclusions with CSRF-backed API inputs and does not submit", async () => {
    const { container, unmount } = await renderLive();
    await flush();
    await setTextarea(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注 N-1 正文"]')!, "edited body");
    await act(async () => { findButton(container, "保存反馈草稿").click(); await Promise.resolve(); });
    expect(saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveFeedbackDraft).mock.calls[0]![0]).toEqual({
      itemId: "W-1",
      sessionId: "RVS-1",
      candidate: CANDIDATE,
      entries: [
        { noteId: "N-1", version: 2, body: "edited body", source: "arca-manual", included: true, staleReason: null },
        { noteId: "N-2", version: 2, body: "old anchor", source: "arca-import", included: false, staleReason: "content_shifted" },
      ],
    });
    expect(submitReviewFeedback).not.toHaveBeenCalled();
    expect(container.textContent).toContain("草稿已保存，等待你确认");
    await unmount();
  });

  it("keeps edits and dirty state visible when the live draft save fails", async () => {
    vi.mocked(saveFeedbackDraft).mockRejectedValueOnce(
      new ApiError("Stale revision.", 409, "STALE_REVISION", {
        error: { code: "STALE_REVISION", reason: "stale_revision", message: "Stale revision." },
      }),
    );
    const { container, unmount } = await renderLive();
    await flush();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注 N-1 正文"]')!;
    await setTextarea(textarea, "unsaved edit");
    await act(async () => {
      findButton(container, "保存反馈草稿").click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("草稿保存失败");
    expect(container.textContent).toContain("目标修订已更新");
    expect(container.textContent).not.toContain("草稿已保存");
    expect(container.textContent).toContain("有未保存修改");
    expect(textarea.value).toBe("unsaved edit");
    await unmount();
  });

  it("imports a pasted Arca draft only after explicit action and refreshes the session", async () => {
    const initial = reviewContext();
    const imported = {
      id: "A-3", noteId: "N-3", version: 1, ticketId: "T-1", candidate: CANDIDATE,
      file: "src/a.ts", lineStart: 3, lineEnd: 4, body: "Please cover the null branch.",
      source: "arca-manual", createdAt: NOW, staleReason: null, relocation: null,
    };
    const refreshed = reviewContext({
      annotations: [...initial.annotations, imported],
      audit: {
        entries: [
          ...initial.audit.entries,
          {
            key: "import:A-3", kind: "annotation_imported", itemId: "W-1", projectId: "demo",
            ticketId: "T-1", noteId: "N-3", candidate: CANDIDATE, actor: "Administrator",
            at: NOW, reason: null,
          },
        ],
        nextCursor: null,
        total: 2,
      },
    });
    vi.mocked(getReviewContext).mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
    const { container, unmount } = await renderLive();
    await flush();
    const draft = {
      noteId: "N-3", version: 1, ticketId: "T-1", candidate: CANDIDATE,
      file: "src/a.ts", lineRange: { start: 3, end: 4 },
      body: "Please cover the null branch.", source: "arca-manual",
      createdAt: "2026-12-20T01:00:00.000Z",
    };
    const importInput = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arca 批注或草案输入"]')!;
    await setTextarea(importInput, JSON.stringify(draft));
    expect(importReviewAnnotation).not.toHaveBeenCalled();
    await act(async () => {
      findButton(container, "导入批注草案").click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(importReviewAnnotation).toHaveBeenCalledWith("W-1", "RVS-1", {
      noteId: "N-3",
      version: 1,
      file: "src/a.ts",
      lineRange: { start: 3, end: 4 },
      body: "Please cover the null branch.",
      source: "arca-manual",
      createdAt: "2026-12-20T01:00:00.000Z",
    });
    expect(getReviewContext).toHaveBeenLastCalledWith("W-1", { sessionId: "RVS-1" });
    expect(container.textContent).toContain("N-3");
    expect(container.textContent).toContain("已导入 1 条批注，仍需你确认");
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arca 批注或草案输入"]')!.value).toBe("");
    expect(saveFeedbackDraft).not.toHaveBeenCalled();
    expect(submitReviewFeedback).not.toHaveBeenCalled();
    await unmount();
  });

  it("imports the exact raw text copied by Arca v1.4.215 without making a write", async () => {
    const initial = reviewContext();
    const raw = [
      "File: src/a.ts",
      "Line: 12",
      'User comment: "P2-018 acceptance: clarify the added line."',
    ].join("\n");
    vi.mocked(getReviewContext).mockResolvedValueOnce(initial).mockResolvedValueOnce(initial);
    const { container, unmount } = await renderLive();
    await flush();
    const importInput = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arca 批注或草案输入"]')!;
    await setTextarea(importInput, raw);
    await act(async () => {
      findButton(container, "导入批注草案").click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(importReviewAnnotation).toHaveBeenCalledWith("W-1", "RVS-1", {
      noteId: expect.stringMatching(/^arca-clipboard-[a-f0-9]{32}$/),
      version: 1,
      file: "src/a.ts",
      lineRange: { start: 12, end: 12 },
      body: "P2-018 acceptance: clarify the added line.",
      source: "arca-manual",
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    expect(saveFeedbackDraft).not.toHaveBeenCalled();
    expect(submitReviewFeedback).not.toHaveBeenCalled();
    await unmount();
  });

  it("rejects a pasted draft from another candidate without making a write", async () => {
    const { container, unmount } = await renderLive();
    await flush();
    const raw = JSON.stringify({
      noteId: "N-WRONG", version: 1, ticketId: "T-1", candidate: "c".repeat(40),
      file: "src/a.ts", lineRange: { start: 1, end: 1 }, body: "stale draft",
      source: "arca-manual", createdAt: NOW,
    });
    const importInput = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arca 批注或草案输入"]')!;
    await setTextarea(importInput, raw);
    await act(async () => { findButton(container, "导入批注草案").click(); });
    expect(importReviewAnnotation).not.toHaveBeenCalled();
    expect(container.textContent).toContain("历史版本");
    expect(importInput.value).toBe(raw);
    await unmount();
  });

  it("reports partial import failures, retains failed drafts and preserves unsaved feedback edits", async () => {
    const initial = reviewContext();
    const imported = {
      id: "A-3", noteId: "N-3", version: 1, ticketId: "T-1", candidate: CANDIDATE,
      file: "src/a.ts", lineStart: 3, lineEnd: 4, body: "Valid note.",
      source: "arca-manual", createdAt: NOW, staleReason: null, relocation: null,
    };
    const refreshed = reviewContext({ annotations: [...initial.annotations, imported] });
    vi.mocked(getReviewContext).mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
    vi.mocked(importReviewAnnotation)
      .mockResolvedValueOnce({ import: { ok: true, reason: null, id: "A-3", duplicate: false } })
      .mockRejectedValueOnce(new ApiError("Empty body.", 409, "EMPTYBODY", {
        error: { code: "EMPTYBODY", reason: "emptyBody", message: "The annotation body is empty." },
      }));
    const { container, unmount } = await renderLive();
    await flush();
    await setTextarea(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注 N-1 正文"]')!,
      "keep this unsaved edit",
    );
    const validDraft = {
      noteId: "N-3", version: 1, file: "src/a.ts", lineRange: { start: 3, end: 4 },
      body: "Valid note.", source: "arca-manual", createdAt: NOW,
    };
    const invalidDraft = {
      noteId: "N-4", version: 1, file: "src/a.ts", lineRange: { start: 1, end: 1 },
      body: "", source: "arca-manual", createdAt: NOW,
    };
    await setTextarea(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arca 批注或草案输入"]')!,
      JSON.stringify([validDraft, invalidDraft]),
    );
    await act(async () => {
      findButton(container, "导入批注草案").click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(importReviewAnnotation).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("N-3");
    expect(container.textContent).toContain("已导入 1 条批注");
    expect(container.textContent).toContain("1 条导入失败");
    expect(container.textContent).toContain("批注正文不能为空");
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注 N-1 正文"]')!.value)
      .toBe("keep this unsaved edit");
    expect(container.textContent).toContain("有未保存修改");
    expect(JSON.parse(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Arca 批注或草案输入"]')!.value,
    )).toEqual({
      ...invalidDraft,
      ticketId: "T-1",
      candidate: CANDIDATE,
    });
    expect(saveFeedbackDraft).not.toHaveBeenCalled();
    expect(submitReviewFeedback).not.toHaveBeenCalled();
    await unmount();
  });

  it("requires an explicit relocation click and then shows the new authoritative version", async () => {
    const original = reviewContext();
    const relocated = reviewContext({
      annotations: [
        original.annotations[0]!,
        {
          ...original.annotations[1]!,
          version: 3,
          candidate: CANDIDATE,
          lineStart: 25,
          lineEnd: 27,
          staleReason: null,
          relocation: null,
        },
      ],
    });
    vi.mocked(getReviewContext).mockResolvedValueOnce(original).mockResolvedValueOnce(relocated);
    vi.mocked(relocateReviewAnnotation).mockResolvedValue({
      relocation: { ok: true, reason: null, id: "ANN-3", duplicate: false },
      noteId: "N-2",
      version: 3,
    });
    const { container, unmount } = await renderLive();
    await flush();
    expect(relocateReviewAnnotation).not.toHaveBeenCalled();
    expect(container.textContent).toContain("已证明新位置：src/a.ts:25-27");
    await act(async () => { findButton(container, "确认新位置").click(); await Promise.resolve(); await Promise.resolve(); });
    expect(relocateReviewAnnotation).toHaveBeenCalledWith("W-1", "A-2", "RVS-1");
    expect(container.textContent).toContain("N-2 · 来源 arca-import · 版本 3");
    const checkbox = container.querySelector<HTMLInputElement>('input[aria-label="包含 N-2"]')!;
    expect(checkbox.disabled).toBe(false);
    expect(checkbox.checked).toBe(true);
    await unmount();
  });

  it("requires a second explicit confirmation, saves first, then submits exactly once", async () => {
    const onSubmitted = vi.fn();
    vi.mocked(submitReviewFeedback).mockResolvedValue({
      result: {
        ok: true, reason: null, inputId: "IN-1", reworkTicketId: "T-REWORK",
        duplicate: false, noteIds: ["N-1"],
      },
    });
    const { container, unmount } = await renderLive({ onSubmitted });
    await flush();
    await act(async () => { findButton(container, "准备确认反馈").click(); });
    expect(saveFeedbackDraft).not.toHaveBeenCalled();
    expect(submitReviewFeedback).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(document.activeElement?.textContent).toContain("取消");
    expect(container.textContent).toContain("若该工单已交付，服务端会建立等待你确认的返工工单");
    expect(container.textContent).toContain("输入队列");
    await act(async () => {
      findButton(container, "确认提交给工单 T-1").click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(submitReviewFeedback).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveFeedbackDraft).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(submitReviewFeedback).mock.invocationCallOrder[0]!);
    expect(submitReviewFeedback).toHaveBeenCalledWith("W-1", {
      revision: 2,
      ticketId: "T-1",
      reviewSessionId: "RVS-1",
      candidate: CANDIDATE,
      entries: [
        { noteId: "N-1", version: 1, body: "tighten this check", source: "arca-manual", included: true, staleReason: null },
        { noteId: "N-2", version: 2, body: "old anchor", source: "arca-import", included: false, staleReason: "content_shifted" },
      ],
    });
    expect(onSubmitted).toHaveBeenCalledWith(expect.objectContaining({ inputId: "IN-1", reworkTicketId: "T-REWORK" }));
    expect(container.textContent).toContain("T-REWORK");
    expect(container.textContent).toContain("未自动批准或交付");
    await unmount();
  });

  it("dismisses the confirmation with Escape and ignores a duplicate confirm click", async () => {
    let resolveSubmit!: (value: Awaited<ReturnType<typeof submitReviewFeedback>>) => void;
    vi.mocked(submitReviewFeedback).mockImplementationOnce(() => new Promise((resolve) => {
      resolveSubmit = resolve;
    }));
    const { container, unmount } = await renderLive();
    await flush();
    await act(async () => { findButton(container, "准备确认反馈").click(); });
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    await act(async () => { findButton(container, "准备确认反馈").click(); });
    const confirmButton = findButton(container, "确认提交给工单 T-1");
    await act(async () => {
      confirmButton.click();
      confirmButton.click();
      await Promise.resolve();
    });
    expect(saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(submitReviewFeedback).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSubmit({
        result: {
          ok: true, reason: null, inputId: "IN-1", reworkTicketId: null,
          duplicate: false, noteIds: ["N-1"],
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await unmount();
  });

  it("keeps the edited draft visible when submission is rejected as expired", async () => {
    const onSubmitted = vi.fn();
    vi.mocked(submitReviewFeedback).mockRejectedValue(
      new ApiError("Candidate changed.", 409, "EXPIRED_CANDIDATE", {
        error: { code: "EXPIRED_CANDIDATE", reason: "expired_candidate", message: "Candidate changed." },
      }),
    );
    const { container, unmount } = await renderLive({ onSubmitted });
    await flush();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注 N-1 正文"]')!;
    await setTextarea(textarea, "keep this edit");
    await act(async () => { findButton(container, "准备确认反馈").click(); });
    await act(async () => {
      findButton(container, "确认提交给工单 T-1").click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(submitReviewFeedback).toHaveBeenCalledTimes(1);
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(container.textContent).toContain("候选版本已更新");
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注 N-1 正文"]')!.value).toBe("keep this edit");
    await unmount();
  });

  it("keeps stale state visible when the review session is no longer current", async () => {
    const current = reviewContext();
    const staleSession = { ...current.session!, status: "stale" as const };
    vi.mocked(getReviewContext).mockResolvedValue(reviewContext({
      session: staleSession,
      sessions: [staleSession],
    }));
    vi.mocked(createReviewSession).mockResolvedValue({ session: current.session!, duplicate: false });
    const { container, unmount } = await renderLive();
    await flush();
    expect(container.textContent).toContain("该审阅会话已过期");
    expect(container.querySelector("textarea")).toBeNull();
    expect(findButton(container, "检查当前候选").disabled).toBe(false);
    await act(async () => { findButton(container, "检查当前候选").click(); await Promise.resolve(); });
    expect(createReviewSession).toHaveBeenCalledWith("W-1", "T-1");
    await unmount();
  });

  it("clears the old ticket's annotations immediately when switching review scope", async () => {
    const first = reviewContext({
      tickets: [
        { ticketId: "T-1", state: "DELIVERED", role: "step", attempt: 1 },
        { ticketId: "T-2", state: "DELIVERED", role: "step", attempt: 1 },
      ],
    });
    const secondSession = {
      ...first.session!,
      id: "RVS-2",
      ticketId: "T-2",
    };
    const second = reviewContext({
      tickets: first.tickets,
      defaultTicketId: "T-2",
      sessions: [secondSession],
      session: secondSession,
      annotations: [{
        ...first.annotations[0]!,
        id: "A-9",
        noteId: "N-9",
        body: "second ticket only",
      }],
      audit: { entries: [], nextCursor: null, total: 0 },
    });
    let resolveSecond!: (value: ReviewContext) => void;
    const pendingSecond = new Promise<ReviewContext>((resolve) => { resolveSecond = resolve; });
    vi.mocked(getReviewContext)
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => pendingSecond);
    const { container, unmount } = await renderLive();
    await flush();
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="选择审阅工单"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
      setter.call(select, "T-2");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Never keep showing the previous ticket while the scoped read is in flight.
    expect(container.textContent).toContain("正在加载审阅上下文");
    expect(container.textContent).not.toContain("tighten this check");
    expect(getReviewContext).toHaveBeenLastCalledWith("W-1", { ticketId: "T-2" });
    await act(async () => { resolveSecond(second); await Promise.resolve(); await Promise.resolve(); });
    expect(container.textContent).toContain("RVS-2");
    expect(container.textContent).toContain("N-9");
    expect(container.textContent).not.toContain("N-1");
    await unmount();
  });

  it("loads later audit pages through the explicit cursor route", async () => {
    const initial = reviewContext({
      audit: {
        entries: reviewContext().audit.entries,
        nextCursor: "cursor-1",
        total: 2,
      },
    });
    vi.mocked(getReviewContext).mockResolvedValue(initial);
    vi.mocked(getReviewAudit).mockResolvedValue({
      entries: [{
        key: "event:9", kind: "feedback_submitted", itemId: "W-1", projectId: "demo",
        ticketId: "T-1", noteId: "N-1", candidate: CANDIDATE, actor: "Administrator",
        at: NOW, reason: null,
      }],
      nextCursor: null,
      total: 2,
    });
    const { container, unmount } = await renderLive();
    await flush();
    await act(async () => { findButton(container, "加载更多审阅记录").click(); await Promise.resolve(); });
    expect(getReviewAudit).toHaveBeenCalledWith("W-1", { afterKey: "cursor-1", limit: 50 });
    expect(container.textContent).toContain("反馈进入工单输入");
    expect(container.textContent).toContain("已显示 2 / 2 条");
    await unmount();
  });
});
