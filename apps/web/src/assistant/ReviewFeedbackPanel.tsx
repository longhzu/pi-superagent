// P2-010..012: the live review workspace inside the Pi detail drawer. Mounting performs only a
// scoped GET. Session creation, annotation import, relocation, draft saves and confirmed feedback
// submission all require an explicit action and go through the authenticated API client.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { arcaClipboardNoteId, parseArcaClipboardNotes } from "@superagent/contracts/annotation-clipboard";
import {
  ApiError,
  createReviewSession,
  getReviewAudit,
  getReviewContext,
  importReviewAnnotation,
  relocateReviewAnnotation,
  saveFeedbackDraft,
  submitReviewFeedback,
  type FeedbackDraftEntry,
  type ReviewAnnotation,
  type ReviewAnnotationImportDraft,
  type ReviewAuditPage,
  type ReviewContext,
  type ReviewContextQuery,
  type ReviewFeedbackSubmitResult,
} from "../api.js";

const STALE_LABELS: Record<string, string> = {
  candidate_changed: "候选版本已变化",
  content_shifted: "内容已移动",
  context_lost: "上下文丢失",
  multiple_candidates: "多个候选位置",
  file_binary_or_missing: "文件为二进制或已缺失",
};

const SESSION_STATUS_LABELS: Record<string, string> = {
  current: "当前候选",
  stale: "已过期",
  closed: "已关闭",
};

const AUDIT_KIND_LABELS: Record<string, string> = {
  annotation_imported: "导入原始批注",
  feedback_confirmed: "用户确认反馈",
  feedback_submitted: "反馈进入工单输入",
  rework_linked: "关联返工工单",
};

const REVIEW_FAILURE_LABELS: Record<string, string> = {
  expired_candidate: "候选版本已更新，请刷新审阅上下文后重新确认。",
  review_session_stale: "该审阅会话已过期，请检查当前候选并建立新的审阅会话。",
  review_session_not_found: "审阅会话不存在或当前范围不可见。",
  review_session_scope_mismatch: "当前范围无权访问此审阅会话。",
  stale_revision: "目标修订已更新，请刷新后重试。",
  stale_annotation: "包含的批注已过期，请重新定位或剔除后再提交。",
  unknown_annotation: "批注来源或版本已变化，请刷新后重试。",
  invalid_entry: "批注正文无效，或包含不允许提交的内容。",
  no_included_entries: "至少选择一条可提交的批注。",
  ticket_terminal: "工单已经结束，无法继续接收这份反馈。",
  ticket_item_mismatch: "工单与当前目标不匹配，无法提交反馈。",
  multiple_candidates: "找到多个可能的批注位置，请手动重新批注。",
  context_lost: "原上下文已丢失，无法证明新位置，请重新批注。",
  content_shifted: "内容位置已变化，请确认新的位置后再使用。",
  file_binary_or_missing: "文件为二进制或已缺失，无法自动定位。",
  annotation_current: "这条批注已经位于当前候选，无需重新定位。",
  annotation_not_found: "批注不存在或已不属于当前目标。",
  ticket_not_found: "关联工单不存在或已被移除。",
  ticket_project_mismatch: "关联工单不属于当前项目，无法建立审阅。",
  review_session_registration_failed: "无法保存审阅会话，请刷新后重试。",
  feedback_submit_failed: "反馈未能提交，请核对工单与当前候选后重试。",
  not_found: "目标、工单或审阅资源不存在，或你当前无权查看。",
  forbidden: "当前账号无权执行这项审阅操作。",
  unauthorized: "登录已失效，请重新登录后再试。",
  candidate_file_unavailable: "当前候选文件不可读取，无法完成审阅操作。",
  binary_file: "目标是二进制文件，不能导入文本批注。",
  review_workspace_unavailable: "当前工单还没有可审阅的本地工作区。",
  uncommitted_candidate_not_persisted: "工作区仍有未提交改动，无法绑定审阅候选。",
  candidate_inspection_failed: "无法确认当前候选版本。",
  base_commit_missing: "工单缺少可信的起始版本。",
  invalid_argument: "批注草案格式无效或缺少必填字段。",
  missingNoteId: "批注草案缺少 noteId。",
  badVersion: "批注草案版本号必须是正整数。",
  missingTicket: "批注草案缺少工单信息。",
  missingCandidate: "批注草案缺少候选版本。",
  absolutePath: "批注文件必须是仓库相对路径。",
  pathTraversal: "批注文件路径必须使用 / 分隔，且不能包含上级目录。",
  missingFile: "批注文件不在当前候选的可审阅范围内。",
  reversedRange: "批注的起始行不能大于结束行。",
  rangeOutOfBounds: "批注行号超出当前候选文件范围。",
  emptyBody: "批注正文不能为空。",
  bodyTooLong: "批注正文超过 20000 个字符。",
  unknownEncoding: "批注正文包含无法识别的编码字符。",
  secretInBody: "批注正文不能包含凭据或密钥赋值。",
  commandInBody: "批注正文不能包含可执行的命令。",
  version_conflict: "相同批注版本已存在且内容不同，请提高版本号后重试。",
  stale_version: "批注版本低于已有版本，请使用更新的草案。",
  stale_candidate: "批注草案对应当前候选之外的历史版本。",
  ticket_mismatch: "批注草案与当前审阅工单不匹配。",
  review_session_closed: "该审阅会话已关闭，不能继续导入批注。",
  annotation_import_failed: "批注导入失败，请核对草案后重试。",
};

export interface ReviewFeedbackPanelProps {
  itemId: string;
  /** Compatibility presentation mode: when supplied, no network call is made. */
  candidate?: string;
  initialEntries?: FeedbackDraftEntry[];
  onSave?: (entries: FeedbackDraftEntry[]) => void | Promise<void>;
  onOpenTicket?: (ticketId: string) => void;
  onSubmitted?: (result: ReviewFeedbackSubmitResult) => void;
}

function reviewReason(cause: unknown): string {
  if (cause instanceof ApiError) {
    const body = cause.body as { error?: { reason?: unknown } } | null;
    if (typeof body?.error?.reason === "string") return body.error.reason;
    return cause.code?.toLowerCase() ?? "";
  }
  return "";
}

/** Turn a server failure into a stable, user-facing explanation. */
export function reviewFailureMessage(cause: unknown): string {
  const reason = reviewReason(cause);
  const mapped = REVIEW_FAILURE_LABELS[reason];
  if (mapped) return mapped;
  return cause instanceof Error ? cause.message : String(cause);
}

const MAX_IMPORT_DRAFTS = 200;
const MAX_IMPORT_TEXT_CHARS = 5_000_000;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DRAFT_SPECIFIC_IMPORT_REASONS = new Set([
  "missingNoteId",
  "badVersion",
  "missingTicket",
  "missingCandidate",
  "absolutePath",
  "pathTraversal",
  "missingFile",
  "reversedRange",
  "rangeOutOfBounds",
  "emptyBody",
  "bodyTooLong",
  "unknownEncoding",
  "secretInBody",
  "commandInBody",
  "version_conflict",
  "stale_version",
]);
const IMPORT_PLACEHOLDER = `File: src/app.ts
Line: 10
User comment: "请补充边界检查"

也可以粘贴 Pi 批注草案 JSON。`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function importString(
  record: Record<string, unknown>,
  key: string,
  label: string,
  maxLength: number,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label}缺少 ${key}。`);
  }
  if (value.trim().length > maxLength) throw new Error(`${label}的 ${key} 超过 ${maxLength} 个字符。`);
  return value.trim();
}

function unpackAnnotationDrafts(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isRecord(value)) {
    if (Array.isArray(value.drafts)) return value.drafts;
    if (Array.isArray(value.annotations)) return value.annotations;
    return [value];
  }
  throw new Error("批注草案必须是 JSON 对象或数组。");
}

function parseImportJson(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("请粘贴 Arca 复制的行批注，或 Pi 批注草案 JSON。");
  if (trimmed.length > MAX_IMPORT_TEXT_CHARS) throw new Error("批注草案内容过大。");
  try {
    return unpackAnnotationDrafts(JSON.parse(trimmed) as unknown);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) {
    try {
      return lines.flatMap((line) => unpackAnnotationDrafts(JSON.parse(line) as unknown));
    } catch {
      // Fall through to the stable parse error below.
    }
  }
  throw new Error("输入既不是 Arca 复制的行批注，也不是有效的 Pi 批注草案 JSON。");
}

/**
 * Parse either the plain text copied by Arca's "Copy all notes" button or a Pi JSON draft
 * (single object, array, `{drafts: []}`, or JSON Lines). Ticket and candidate metadata are
 * checked when present, then stripped because the server binds both from the review session.
 */
export function parseAnnotationImportDrafts(
  raw: string,
  scope: { ticketId: string; candidate: string },
  now = new Date().toISOString(),
): ReviewAnnotationImportDraft[] {
  const trimmed = raw.trim();
  let values: unknown[] | null = null;
  try {
    values = parseImportJson(raw);
  } catch (cause) {
    // Raw Arca clipboard output is intentionally not JSON. Keep JSON-shaped malformed input
    // explicit, while giving genuine clipboard text to the stricter line-note parser.
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) throw cause;
    const notes = parseArcaClipboardNotes(raw);
    if (notes.length > MAX_IMPORT_DRAFTS) {
      throw new Error(`一次最多导入 ${MAX_IMPORT_DRAFTS} 条批注草案。`);
    }
    const createdAt = new Date(now);
    if (Number.isNaN(createdAt.getTime())) throw new Error("导入时间不是有效的时间。");
    return notes.map((note) => {
      if (!note.body.trim()) throw new Error("Arca 批注正文不能为空。");
      if (note.body.length > 20_000) throw new Error("Arca 批注正文超过 20000 个字符。");
      return {
        noteId: arcaClipboardNoteId(note),
        version: 1,
        file: note.file,
        lineRange: note.lineRange,
        body: note.body,
        source: "arca-manual",
        createdAt: createdAt.toISOString(),
      };
    });
  }
  if (values.length === 0) throw new Error("没有可导入的批注草案。");
  if (values.length > MAX_IMPORT_DRAFTS) throw new Error(`一次最多导入 ${MAX_IMPORT_DRAFTS} 条批注草案。`);
  return values.map((value, index) => {
    const label = values.length > 1 ? `第 ${index + 1} 条批注` : "批注草案";
    if (!isRecord(value)) throw new Error(`${label}必须是 JSON 对象。`);
    if (value.ticketId !== undefined) {
      if (typeof value.ticketId !== "string" || value.ticketId.trim() !== scope.ticketId) {
        throw new Error(`${label}属于其他审阅工单。`);
      }
    }
    if (value.candidate !== undefined) {
      if (typeof value.candidate !== "string" || value.candidate.trim() !== scope.candidate) {
        throw new Error(`${label}对应当前候选之外的历史版本。`);
      }
    }

    const noteId = importString(value, "noteId", label, 160);
    const version = value.version;
    if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > 1_000_000) {
      throw new Error(`${label}的 version 必须是 1 到 1000000 之间的整数。`);
    }
    const file = importString(value, "file", label, 500);
    if (!isRecord(value.lineRange)) throw new Error(`${label}缺少 lineRange。`);
    const start = value.lineRange.start;
    const end = value.lineRange.end;
    if (!Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 1 || (end as number) < 1) {
      throw new Error(`${label}的 lineRange 必须是正整数行号。`);
    }
    if (typeof value.body !== "string") throw new Error(`${label}缺少 body。`);
    if (value.body.length > 20_000) throw new Error(`${label}的正文超过 20000 个字符。`);
    const source = importString(value, "source", label, 100);
    const createdAt = importString(value, "createdAt", label, 100);
    if (!ISO_TIMESTAMP.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
      throw new Error(`${label}的 createdAt 必须是带时区的 ISO 时间。`);
    }
    return {
      noteId,
      version: version as number,
      file,
      lineRange: { start: start as number, end: end as number },
      body: value.body,
      source,
      createdAt: new Date(createdAt).toISOString(),
    };
  });
}

/** Preserve unsaved local edits for notes that still exist after an import-triggered refresh. */
export function mergeLocalFeedbackEntries(
  authoritative: FeedbackDraftEntry[],
  local: FeedbackDraftEntry[],
): FeedbackDraftEntry[] {
  const pending = new Map(local.map((entry) => [entry.noteId, entry]));
  return authoritative.map((entry) => {
    const edited = pending.get(entry.noteId);
    if (!edited || edited.source !== entry.source || edited.version < entry.version) return entry;
    return {
      ...entry,
      version: Math.max(edited.version, entry.version),
      body: edited.body,
      included: entry.staleReason ? false : edited.included,
    };
  });
}

/**
 * Merge the server's latest annotation list with an editable saved draft. The annotation list is
 * authoritative for source, version floor and stale state; the draft may only supply edits or an
 * exclusion for an entry that still names the same source and is not older than the annotation.
 */
export function feedbackEntriesFromContext(context: ReviewContext): FeedbackDraftEntry[] {
  const draftEntries = context.draft && context.draft.candidate === context.session?.candidateKey
    ? context.draft.entries
    : [];
  const drafts = new Map(draftEntries.map((entry) => [entry.noteId, entry]));
  const entries = context.annotations.map((annotation) => {
    const draft = drafts.get(annotation.noteId);
    const usableDraft = draft && draft.source === annotation.source && draft.version >= annotation.version
      ? draft
      : null;
    return {
      noteId: annotation.noteId,
      version: usableDraft?.version ?? annotation.version,
      body: usableDraft?.body ?? annotation.body,
      source: annotation.source,
      included: annotation.staleReason ? false : (usableDraft?.included ?? true),
      staleReason: annotation.staleReason,
    };
  });
  // A legacy or partially migrated context may still carry a draft without annotation views.
  if (entries.length === 0 && context.annotations.length === 0 && draftEntries.length > 0) {
    return draftEntries.map((entry) => ({ ...entry }));
  }
  return entries;
}

function includedCount(entries: FeedbackDraftEntry[]): number {
  return entries.filter((entry) => entry.included && !entry.staleReason).length;
}

function reviewEntriesForSubmit(entries: FeedbackDraftEntry[]): FeedbackDraftEntry[] {
  return entries.map((entry) => entry.staleReason ? { ...entry, included: false } : { ...entry });
}

interface EntryListProps {
  entries: FeedbackDraftEntry[];
  annotations: Map<string, ReviewAnnotation>;
  editable: boolean;
  busy: boolean;
  enforceStale: boolean;
  onToggle: (noteId: string) => void;
  onEdit: (noteId: string, body: string) => void;
  onRelocate: (annotation: ReviewAnnotation) => void;
  relocatingId: string | null;
}

function ReviewEntryList({
  entries, annotations, editable, busy, enforceStale, onToggle, onEdit, onRelocate, relocatingId,
}: EntryListProps) {
  return (
    <ul className="review-feedback-list">
      {entries.map((entry) => {
        const annotation = annotations.get(entry.noteId);
        const stale = Boolean(entry.staleReason);
        const active = entry.included && (!enforceStale || !stale);
        const relocation = annotation?.relocation;
        const canRelocate = stale
          && relocation !== null
          && relocation !== undefined
          && !relocation.multipleCandidates
          && relocation.relocatedLineStart !== null
          && relocation.relocatedLineEnd !== null;
        return (
          <li key={entry.noteId} className={active ? "" : "excluded"}>
            <label className="review-entry-check">
              <input
                type="checkbox"
                checked={active}
                disabled={!editable || busy || (enforceStale && stale)}
                onChange={() => onToggle(entry.noteId)}
                aria-label={`包含 ${entry.noteId}`}
              />
              <span>{entry.noteId} · 来源 {entry.source} · 版本 {entry.version}</span>
            </label>
            {annotation && (
              <span className="review-anchor">
                {annotation.file}:{annotation.lineStart}
                {annotation.lineEnd !== annotation.lineStart ? `-${annotation.lineEnd}` : ""}
              </span>
            )}
            {entry.staleReason && (
              <span className="tag review-stale">
                陈旧：{STALE_LABELS[entry.staleReason] ?? entry.staleReason}
              </span>
            )}
            {stale && canRelocate && annotation && relocation && (
              <div className="review-relocate">
                <span>
                  已证明新位置：
                  {annotation.file}:{relocation.relocatedLineStart}
                  {relocation.relocatedLineEnd !== relocation.relocatedLineStart ? `-${relocation.relocatedLineEnd}` : ""}
                </span>
                <button
                  type="button"
                  className="button"
                  disabled={!editable || busy}
                  onClick={() => onRelocate(annotation)}
                >
                  {relocatingId === annotation.id ? "正在重新定位…" : "确认新位置"}
                </button>
              </div>
            )}
            {stale && !canRelocate && (
              <span className="section-note">
                {relocation?.multipleCandidates
                  ? "出现多个候选位置，需要重新批注。"
                  : "无法自动证明新位置，需要重新批注。"}
              </span>
            )}
            <textarea
              value={entry.body}
              disabled={!editable || busy}
              maxLength={20_000}
              rows={3}
              onChange={(event) => onEdit(entry.noteId, event.target.value)}
              aria-label={`批注 ${entry.noteId} 正文`}
            />
          </li>
        );
      })}
    </ul>
  );
}

export function ReviewFeedbackPanel({
  itemId,
  candidate,
  initialEntries,
  onSave,
  onOpenTicket,
  onSubmitted,
}: ReviewFeedbackPanelProps) {
  const live = initialEntries === undefined;
  const [entries, setEntries] = useState<FeedbackDraftEntry[]>(() => initialEntries ?? []);
  const [context, setContext] = useState<ReviewContext | null>(null);
  const [audit, setAudit] = useState<ReviewAuditPage | null>(null);
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [loading, setLoading] = useState(live);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "status" | "alert"; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [submitted, setSubmitted] = useState<ReviewFeedbackSubmitResult | null>(null);
  const [relocatingId, setRelocatingId] = useState<string | null>(null);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);
  const [importText, setImportText] = useState("");
  const requestSeq = useRef(0);
  const submitLock = useRef(false);

  const applyContext = useCallback((next: ReviewContext) => {
    setContext(next);
    setAudit(next.audit);
    setEntries(feedbackEntriesFromContext(next));
    setSelectedTicketId(next.session?.ticketId ?? next.defaultTicketId);
    setConfirming(false);
    setDirty(false);
    setRelocatingId(null);
    setCopyMessage(null);
  }, []);

  const loadContext = useCallback(async (
    query: ReviewContextQuery,
    options: { clear?: boolean } = {},
  ): Promise<boolean> => {
    const sequence = ++requestSeq.current;
    setLoading(true);
    setMessage(null);
    if (options.clear) {
      setContext(null);
      setAudit(null);
      setEntries([]);
      setConfirming(false);
      setDirty(false);
      setSubmitted(null);
      setImportText("");
    }
    try {
      const next = await getReviewContext(itemId, query);
      if (sequence !== requestSeq.current) return false;
      applyContext(next);
      return true;
    } catch (cause) {
      if (sequence !== requestSeq.current) return false;
      setMessage({ tone: "alert", text: `审阅上下文加载失败：${reviewFailureMessage(cause)}` });
      return false;
    } finally {
      if (sequence === requestSeq.current) setLoading(false);
    }
  }, [applyContext, itemId]);

  useEffect(() => {
    if (!live) return;
    void loadContext({}, { clear: true });
    return () => { requestSeq.current += 1; };
  }, [live, loadContext]);

  const annotations = useMemo(
    () => new Map((context?.annotations ?? []).map((annotation) => [annotation.noteId, annotation])),
    [context?.annotations],
  );

  const candidateLabel = live ? context?.session?.candidateKey ?? null : candidate ?? null;
  const session = context?.session ?? null;
  const editable = live
    ? session?.status === "current" && context?.revision !== null && busy === null && !loading
    : busy === null;
  const included = includedCount(entries);
  const emptyIncludedBody = entries.some(
    (entry) => entry.included && !entry.staleReason && entry.body.trim() === "",
  );
  const canConfirm = live
    && session?.status === "current"
    && context?.revision !== null
    && included > 0
    && !emptyIncludedBody
    && busy === null
    && !loading;

  const markDirty = (updater: (previous: FeedbackDraftEntry[]) => FeedbackDraftEntry[]) => {
    setEntries(updater);
    setMessage(null);
    setConfirming(false);
    setSubmitted(null);
    setDirty(true);
  };

  const toggle = (noteId: string) => {
    markDirty((previous) => previous.map((entry) => (
      entry.noteId === noteId && (!live || !entry.staleReason)
        ? { ...entry, included: !entry.included }
        : entry
    )));
  };

  const editBody = (noteId: string, body: string) => {
    markDirty((previous) => previous.map((entry) => (
      entry.noteId === noteId ? { ...entry, body, version: entry.version + 1 } : entry
    )));
  };

  const saveLegacy = async () => {
    if (!onSave) {
      setMessage({ tone: "alert", text: "当前为只读预览，没有连接保存服务，修改不会保存。" });
      return;
    }
    setBusy("save");
    setMessage(null);
    try {
      await onSave(entries);
      setDirty(false);
      setMessage({ tone: "status", text: "草稿已保存，等待你确认。" });
    } catch (cause) {
      setMessage({ tone: "alert", text: `草稿保存失败：${reviewFailureMessage(cause)}` });
    } finally {
      setBusy(null);
    }
  };

  const saveLive = async (): Promise<FeedbackDraftEntry[] | null> => {
    if (!context || !session || loading || busy !== null) return null;
    setBusy("save");
    setMessage(null);
    setConfirming(false);
    setSubmitted(null);
    try {
      const saved = await saveFeedbackDraft({
        itemId,
        sessionId: session.id,
        candidate: session.candidateKey,
        entries,
      });
      const nextContext = { ...context, draft: saved.draft };
      const nextEntries = feedbackEntriesFromContext(nextContext);
      setContext(nextContext);
      setEntries(nextEntries);
      setDirty(false);
      setMessage({ tone: "status", text: "草稿已保存，等待你确认。" });
      return nextEntries;
    } catch (cause) {
      setMessage({ tone: "alert", text: `草稿保存失败：${reviewFailureMessage(cause)}` });
      return null;
    } finally {
      setBusy(null);
    }
  };

  const importAnnotations = async () => {
    if (!context || !session || session.status !== "current" || busy !== null || loading) return;
    let drafts: ReviewAnnotationImportDraft[];
    try {
      drafts = parseAnnotationImportDrafts(importText, {
        ticketId: session.ticketId,
        candidate: session.candidateKey,
      });
    } catch (cause) {
      setMessage({
        tone: "alert",
        text: `批注草案格式无效：${cause instanceof Error ? cause.message : String(cause)}`,
      });
      return;
    }

    setBusy("import");
    setMessage(null);
    setConfirming(false);
    setSubmitted(null);
    const localBefore = entries;
    const preserveLocal = dirty;
    let imported = 0;
    let duplicates = 0;
    const failedDrafts: ReviewAnnotationImportDraft[] = [];
    const errors: string[] = [];

    try {
      for (let index = 0; index < drafts.length; index += 1) {
        const draft = drafts[index]!;
        try {
          const response = await importReviewAnnotation(itemId, session.id, draft);
          if (!response.import.ok) {
            failedDrafts.push(draft);
            const reason = response.import.reason ?? "";
            errors.push(`${draft.noteId}：${REVIEW_FAILURE_LABELS[reason] ?? (reason || "导入服务未确认结果")}`);
            continue;
          }
          if (response.import.duplicate) duplicates += 1;
          else imported += 1;
        } catch (cause) {
          failedDrafts.push(draft);
          errors.push(`${draft.noteId}：${reviewFailureMessage(cause)}`);
          if (!DRAFT_SPECIFIC_IMPORT_REASONS.has(reviewReason(cause))) {
            failedDrafts.push(...drafts.slice(index + 1));
            break;
          }
        }
      }

      const succeeded = imported + duplicates;
      const retainedDrafts = failedDrafts.map((draft) => ({
        ...draft,
        ticketId: session.ticketId,
        candidate: session.candidateKey,
      }));
      setImportText(
        failedDrafts.length === 0
          ? ""
          : JSON.stringify(retainedDrafts.length === 1 ? retainedDrafts[0]! : retainedDrafts, null, 2),
      );

      let refreshed = true;
      if (succeeded > 0) {
        refreshed = await loadContext({ sessionId: session.id });
        if (refreshed && preserveLocal) {
          setEntries((current) => mergeLocalFeedbackEntries(current, localBefore));
          setDirty(true);
        }
      }

      const outcome = imported > 0
        ? duplicates > 0
          ? `已导入 ${imported} 条批注，另有 ${duplicates} 条重复草案未重复写入`
          : `已导入 ${imported} 条批注`
        : duplicates > 0
          ? `${duplicates} 条草案已存在，未重复导入`
          : "";

      if (!refreshed) {
        setMessage({
          tone: "alert",
          text: `${outcome}，但刷新审阅上下文失败，请点击“刷新审阅”核对导入结果。`,
        });
        return;
      }

      if (errors.length > 0) {
        const unattempted = failedDrafts.length - errors.length;
        const details = errors.slice(0, 3).join("；")
          + (errors.length > 3 ? `；另有 ${errors.length - 3} 条失败` : "")
          + (unattempted > 0 ? `；其余 ${unattempted} 条因导入中断未继续发送` : "");
        setMessage({
          tone: "alert",
          text: succeeded > 0
            ? `${outcome}；${errors.length} 条导入失败（${details}）。未成功的草案已保留在输入框中。`
            : `批注导入失败：${details}。草案已保留，请修正后重试。`,
        });
        return;
      }

      setMessage({ tone: "status", text: `${outcome}，仍需你确认后才会提交给工单。` });
    } finally {
      setBusy(null);
    }
  };

  const confirmSubmission = async () => {
    if (!context || !session || context.revision === null || busy !== null || loading || submitLock.current) return;
    submitLock.current = true;
    setBusy("confirm");
    setConfirming(false);
    setMessage(null);
    let result: ReviewFeedbackSubmitResult;
    try {
      // Persist the draft first so a failed or stale submission remains available for retry.
      const saved = await saveFeedbackDraft({
        itemId,
        sessionId: session.id,
        candidate: session.candidateKey,
        entries: reviewEntriesForSubmit(entries),
      });
      setContext((previous) => previous ? { ...previous, draft: saved.draft } : previous);
      setEntries(saved.draft.entries.map((entry) => ({ ...entry })));
      setDirty(false);
      const response = await submitReviewFeedback(itemId, {
        revision: context.revision,
        ticketId: session.ticketId,
        reviewSessionId: session.id,
        candidate: session.candidateKey,
        entries: saved.draft.entries,
      });
      result = response.result;
    } catch (cause) {
      setMessage({ tone: "alert", text: `反馈提交失败：${reviewFailureMessage(cause)}` });
      setBusy(null);
      submitLock.current = false;
      return;
    }

    setSubmitted(result);
    setMessage({
      tone: "status",
      text: result.duplicate
        ? "这条反馈已经提交过，服务器没有生成重复输入。"
        : result.reworkTicketId
          ? "反馈已提交，并创建了等待确认的返工工单。"
          : "反馈已提交到原工单的输入队列。",
    });
    onSubmitted?.(result);

    // Refresh the audit and annotation views, while keeping the submission result visible.
    try {
      const refreshed = await getReviewContext(itemId, { sessionId: session.id });
      setContext(refreshed);
      setAudit(refreshed.audit);
      setEntries(feedbackEntriesFromContext(refreshed));
      setSelectedTicketId(refreshed.session?.ticketId ?? refreshed.defaultTicketId);
    } catch {
      // The write already succeeded; a read refresh failure must not turn it into a false failure.
    } finally {
      setBusy(null);
      submitLock.current = false;
    }
  };

  const createSession = async () => {
    if (!selectedTicketId || busy !== null || loading) return;
    setBusy("create");
    setMessage(null);
    setSubmitted(null);
    try {
      const created = await createReviewSession(itemId, selectedTicketId);
      const loaded = await loadContext({ sessionId: created.session.id }, { clear: true });
      if (loaded) {
        setMessage({
          tone: "status",
          text: created.duplicate ? "已载入当前候选的审阅会话。" : "已建立当前候选的审阅会话。",
        });
      }
    } catch (cause) {
      setMessage({ tone: "alert", text: `审阅会话创建失败：${reviewFailureMessage(cause)}` });
    } finally {
      setBusy(null);
    }
  };

  const relocate = async (annotation: ReviewAnnotation) => {
    if (!session || session.status !== "current" || busy !== null || loading) return;
    const localBefore = entries;
    const preserveLocal = dirty;
    setBusy("relocate");
    setRelocatingId(annotation.id);
    setMessage(null);
    setConfirming(false);
    setSubmitted(null);
    try {
      const result = await relocateReviewAnnotation(itemId, annotation.id, session.id);
      const loaded = await loadContext({ sessionId: session.id });
      if (loaded) {
        if (preserveLocal) {
          setEntries((current) => mergeLocalFeedbackEntries(current, localBefore));
          setDirty(true);
        }
        setMessage({
          tone: "status",
          text: result.relocation.duplicate
            ? `批注 ${result.noteId} 已在版本 ${result.version}。`
            : `批注 ${result.noteId} 已重新定位到版本 ${result.version}，请核对后再提交。`,
        });
      }
    } catch (cause) {
      setMessage({ tone: "alert", text: `重新定位失败：${reviewFailureMessage(cause)}` });
    } finally {
      setRelocatingId(null);
      setBusy(null);
    }
  };

  const refresh = async () => {
    if (loading || busy !== null) return;
    const localBefore = entries;
    const preserveLocal = dirty;
    const query: ReviewContextQuery = session
      ? { sessionId: session.id }
      : selectedTicketId
        ? { ticketId: selectedTicketId }
        : {};
    const loaded = await loadContext(query);
    if (loaded) {
      if (preserveLocal) {
        setEntries((current) => mergeLocalFeedbackEntries(current, localBefore));
        setDirty(true);
      }
      setMessage({ tone: "status", text: "审阅上下文已刷新。" });
    }
  };

  const chooseTicket = async (nextTicketId: string) => {
    if (!nextTicketId || loading || busy !== null) return;
    setSelectedTicketId(nextTicketId);
    await loadContext({ ticketId: nextTicketId }, { clear: true });
  };

  const loadMoreAudit = async () => {
    const page = audit ?? context?.audit;
    if (!page?.nextCursor || busy !== null || loading) return;
    setBusy("audit");
    try {
      const next = await getReviewAudit(itemId, { afterKey: page.nextCursor, limit: 50 });
      setAudit((current) => {
        const base = current ?? page;
        const seen = new Set(base.entries.map((entry) => entry.key));
        return {
          entries: [...base.entries, ...next.entries.filter((entry) => !seen.has(entry.key))],
          nextCursor: next.nextCursor,
          total: next.total,
        };
      });
    } catch (cause) {
      setMessage({ tone: "alert", text: `审阅记录加载失败：${reviewFailureMessage(cause)}` });
    } finally {
      setBusy(null);
    }
  };

  const copyManualDescription = async () => {
    const text = context?.manualOpen?.description;
    if (!text) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setCopyMessage("已复制审阅描述。");
    } catch {
      setCopyMessage("无法自动复制，请选中下方描述文本手动复制。");
    }
  };

  const header = (
    <div className="review-feedback-heading">
      <strong>审阅反馈草稿</strong>
      {candidateLabel && <span className="tag">候选 {candidateLabel.slice(0, 12)}</span>}
      {live && context && (
        <button
          type="button"
          className="button"
          disabled={loading || busy !== null}
          onClick={() => void refresh()}
        >
          {loading ? "正在刷新…" : "刷新审阅"}
        </button>
      )}
    </div>
  );

  if (!live) {
    return (
      <div className="review-feedback-panel" role="group" aria-label="审阅反馈草稿">
        {header}
        {entries.length === 0
          ? <p className="muted">还没有导入的批注。</p>
          : (
            <>
              <p className="section-note">系统只保存供你确认的反馈草稿，不自动发送给 Worker。</p>
              <ReviewEntryList
                entries={entries}
                annotations={annotations}
                editable={editable}
                busy={busy !== null}
                enforceStale={false}
                onToggle={toggle}
                onEdit={editBody}
                onRelocate={() => {}}
                relocatingId={relocatingId}
              />
              <div className="review-feedback-actions">
                <button type="button" className="button" disabled={busy !== null} onClick={() => void saveLegacy()}>
                  保存反馈草稿
                </button>
                {dirty && <span className="section-note">有未保存的修改</span>}
              </div>
              {message && (
                <p className={message.tone === "alert" ? "section-note" : undefined} role={message.tone} aria-live="polite">
                  {message.text}
                </p>
              )}
            </>
          )}
      </div>
    );
  }

  return (
    <section className="review-feedback-panel" aria-label="审阅反馈">
      {header}
      {message && (
        <p
          className={message.tone === "alert" ? "review-alert" : "review-status"}
          role={message.tone}
          aria-live={message.tone === "alert" ? "assertive" : "polite"}
        >
          {message.text}
        </p>
      )}
      {loading && !context && <p className="muted">正在加载审阅上下文…</p>}
      {!loading && !context && (
        <button type="button" className="button" onClick={() => void refresh()}>
          重新加载审阅上下文
        </button>
      )}
      {context && (
        <>
          <div className="review-context-meta">
            <span>目标修订 {context.revision ?? "未确认"}</span>
            {context.tickets.length > 0 && (
              <label>
                审阅工单
                <select
                  value={selectedTicketId ?? ""}
                  disabled={loading || busy !== null}
                  onChange={(event) => void chooseTicket(event.target.value)}
                  aria-label="选择审阅工单"
                >
                  {context.tickets.map((ticket) => (
                    <option key={ticket.ticketId} value={ticket.ticketId}>
                      {ticket.ticketId} · {ticket.state} · {ticket.role}
                      {ticket.attempt > 1 ? ` · 第 ${ticket.attempt} 次` : ""}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {session ? (
            <div className="review-session-card">
              <div className="review-session-head">
                <span>
                  <strong>审阅会话 {session.id}</strong>
                  <small>
                    工单 {session.ticketId} · 第 {session.descriptionVersion} 版 ·{" "}
                    {SESSION_STATUS_LABELS[session.status] ?? session.status}
                  </small>
                </span>
                {onOpenTicket && (
                  <button type="button" className="button" onClick={() => onOpenTicket(session.ticketId)}>
                    打开工单
                  </button>
                )}
              </div>
              <p className="section-note">
                候选 <code title={session.candidateKey}>{session.candidateKey.slice(0, 12)}</code>
                {session.candidateKind === "uncommitted" && <> · HEAD <code title={session.finalHead}>{session.finalHead.slice(0, 12)}</code></>}
                {" · "}起始 <code title={session.baseCommit}>{session.baseCommit.slice(0, 12)}</code>
                {" · "}类型 {session.candidateKind === "committed" ? "已提交候选" : "未提交候选"}
              </p>
              {session.status !== "current" && (
                <div className="review-warning">
                  <p>
                    {session.status === "closed"
                      ? "该审阅会话已关闭，不能保存或提交新的反馈。请先检查当前候选。"
                      : "该审阅会话已过期，不能保存或提交新的反馈。请先检查当前候选。"}
                  </p>
                  <button
                    type="button"
                    className="button"
                    disabled={busy !== null || loading || !selectedTicketId}
                    onClick={() => void createSession()}
                  >
                    {busy === "create" ? "正在检查…" : "检查当前候选"}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="review-session-empty">
              <p>
                {context.revision === null
                  ? "当前目标还没有已确认修订，暂时不能建立审阅会话。"
                  : context.defaultTicketId
                    ? "这个目标还没有审阅会话。建立后会绑定当前工单的候选版本。"
                    : "当前目标还没有关联工单，暂时无法建立审阅会话。"}
              </p>
              {context.revision !== null && context.defaultTicketId && (
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null}
                  onClick={() => void createSession()}
                >
                  {busy === "create" ? "正在建立…" : "开始审阅"}
                </button>
              )}
            </div>
          )}

          {context.manualOpen && session?.status === "current" && (
            <details className="review-manual-open">
              <summary>在 Arca 中手动打开只读审阅</summary>
              <ol>
                {context.manualOpen.steps.map((step) => <li key={step}>{step}</li>)}
              </ol>
              <div className="review-description-actions">
                <span className="mono">{context.manualOpen.directoryReference}</span>
                <button type="button" className="button" onClick={() => void copyManualDescription()}>
                  复制审阅描述
                </button>
              </div>
              {copyMessage && <p className="section-note" role="status">{copyMessage}</p>}
              <pre>{context.manualOpen.description}</pre>
            </details>
          )}

          {session?.status === "current" && (
            <div className="review-editor">
              <div className="review-editor-head">
                <strong>导入批注</strong>
                <span className="section-note">
                  {entries.length} 条 · 已选 {included} 条
                  {dirty ? " · 有未保存修改" : context.draft ? " · 已载入保存的草稿" : ""}
                </span>
              </div>
              <details className="review-import">
                <summary>粘贴导入 Arca 批注</summary>
                <p className="section-note">
                  粘贴 Arca「复制所有笔记」的文本，或 Pi 的 JSON 草案。导入只写入当前审阅会话，不会自动确认或发送给工单。
                </p>
                <textarea
                  value={importText}
                  disabled={!editable}
                  rows={7}
                  maxLength={MAX_IMPORT_TEXT_CHARS}
                  spellCheck={false}
                  placeholder={IMPORT_PLACEHOLDER}
                  aria-label="Arca 批注或草案输入"
                  onChange={(event) => {
                    setImportText(event.target.value);
                    setMessage(null);
                  }}
                />
                <div className="review-feedback-actions">
                  <button
                    type="button"
                    className="button"
                    disabled={!editable || importText.trim() === ""}
                    onClick={() => void importAnnotations()}
                  >
                    {busy === "import" ? "正在导入…" : "导入批注草案"}
                  </button>
                  {importText && (
                    <button
                      type="button"
                      className="button"
                      disabled={!editable}
                      onClick={() => {
                        setImportText("");
                        setMessage(null);
                      }}
                    >
                      清空输入
                    </button>
                  )}
                </div>
              </details>
              {entries.length === 0 ? (
                <p className="muted">还没有导入的批注。</p>
              ) : (
                <>
                  <p className="section-note">
                    系统只保存供你确认的反馈草稿，不自动发送给 Worker。陈旧批注默认剔除，只有确认新位置后才能重新使用。
                  </p>
                  <ReviewEntryList
                    entries={entries}
                    annotations={annotations}
                    editable={editable}
                    busy={busy !== null}
                    enforceStale
                    onToggle={toggle}
                    onEdit={editBody}
                    onRelocate={(annotation) => void relocate(annotation)}
                    relocatingId={relocatingId}
                  />
                  {emptyIncludedBody && <p className="review-alert">包含的批注正文不能为空。</p>}
                  <div className="review-feedback-actions">
                    <button
                      type="button"
                      className="button"
                      disabled={!editable}
                      onClick={() => void saveLive()}
                    >
                      {busy === "save" ? "正在保存…" : "保存反馈草稿"}
                    </button>
                    <button
                      type="button"
                      className="button primary"
                      disabled={!canConfirm}
                      onClick={() => { setConfirming(true); setMessage(null); }}
                    >
                      准备确认反馈
                    </button>
                  </div>
                  {included === 0 && <p className="section-note">至少选择一条可用批注后才能确认提交。</p>}
                  {confirming && (
                    <div
                      className="review-confirm"
                      role="alertdialog"
                      aria-label="确认反馈提交"
                      aria-describedby="review-confirm-detail"
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setConfirming(false);
                        }
                      }}
                    >
                      <p>
                        <strong>确认提交 {included} 条反馈？</strong>
                      </p>
                      <p id="review-confirm-detail">
                        反馈会先保存为草稿，再作为不可信输入提交到工单 {session.ticketId} 的输入队列。
                        若该工单已交付，服务端会建立等待你确认的返工工单。这一步不会批准、合并或发布任何代码。
                      </p>
                      <div className="review-feedback-actions">
                        <button
                          type="button"
                          className="button"
                          disabled={busy !== null}
                          autoFocus
                          onClick={() => setConfirming(false)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="button primary"
                          disabled={busy !== null}
                          onClick={() => void confirmSubmission()}
                        >
                          {busy === "confirm" ? "正在提交…" : `确认提交给工单 ${session.ticketId}`}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {submitted && (
            <div className="review-submit-result" role="status">
              <strong>
                {submitted.duplicate ? "已提交过，未重复生成输入" : "反馈已提交"}
              </strong>
              {submitted.inputId && <span>输入 {submitted.inputId}</span>}
              {submitted.reworkTicketId && (
                <span>
                  返工工单{" "}
                  {onOpenTicket
                    ? (
                      <button type="button" className="ticket-chip" onClick={() => onOpenTicket(submitted.reworkTicketId!)}>
                        {submitted.reworkTicketId}
                      </button>
                    )
                    : submitted.reworkTicketId}
                </span>
              )}
              <span>已包含 {submitted.noteIds.length} 条批注；未自动批准或交付。</span>
            </div>
          )}

          <div className="review-audit">
            <div className="review-editor-head">
              <strong>审阅记录</strong>
              <span className="section-note">
                已显示 {audit?.entries.length ?? 0} / {audit?.total ?? 0} 条
              </span>
            </div>
            {audit && audit.entries.length > 0 ? (
              <ol className="review-audit-list">
                {audit.entries.map((entry) => (
                  <li key={entry.key}>
                    <span>
                      <strong>{AUDIT_KIND_LABELS[entry.kind] ?? entry.kind}</strong>
                      {entry.noteId ? ` · ${entry.noteId}` : ""}
                      {entry.actor ? ` · ${entry.actor}` : ""}
                    </span>
                    <small>
                      {new Date(entry.at).toLocaleString("zh-CN")}
                      {entry.candidate ? ` · 候选 ${entry.candidate.slice(0, 12)}` : ""}
                      {entry.reason ? ` · 原因 ${STALE_LABELS[entry.reason] ?? entry.reason}` : ""}
                    </small>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="muted">还没有审阅记录。</p>
            )}
            {audit?.nextCursor && (
              <button
                type="button"
                className="button"
                disabled={busy !== null}
                onClick={() => void loadMoreAudit()}
              >
                {busy === "audit" ? "正在加载…" : "加载更多审阅记录"}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
