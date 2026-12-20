// P1-010/011: confirm a stop from the item detail and show per-ticket receipts.
// The IDs come from the server preview, never from the current focus or title. In-flight tickets are
// not pre-checked. Result text, not colour, carries the outcome. "All stopped" appears only once the
// server proves it. Failed/unknown receipts may be retried explicitly against the same confirmation;
// a durable "processing" receipt is never retried automatically.

import { useEffect, useState } from "react";
import type { StopPreview } from "@superagent/contracts";
import {
  ApiError, confirmStop, getStopPreview, retryStop,
  type StopConfirmationInput, type StopExecutionResult, type StopTicketOutcome,
} from "../api.js";

const RESULT_LABELS: Record<string, string> = {
  stopped: "已停止", processing: "停止中", failed: "失败", unknown: "未知（需人工处理）",
};

function stopFailureText(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.code === "STOP_CONFIRMATION_STALE") {
      return "任务修订或在途工单集合已经变化，已载入最新预览，请重新选择停止范围。";
    }
    if (cause.code === "NOTHING_TO_STOP") {
      return "当前没有可停止的步骤或工单，预览已更新。";
    }
    if (cause.code === "STOP_NOT_RETRYABLE") {
      return "服务器确认当前没有可安全重试的失败或未知回执；处理中的工单不会自动重试。";
    }
    if (cause.code === "STOP_CONFIRMATION_NOT_FOUND") {
      return "找不到原来的停止确认，请刷新目标详情后再操作。";
    }
  }
  return cause instanceof Error ? cause.message : String(cause);
}

export function StopPanel({ itemId, onDone }: { itemId: string; onDone?: () => void }) {
  const [preview, setPreview] = useState<StopPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"stopFurtherDispatch" | "stopIncludingInFlight" | null>(null);
  const [execution, setExecution] = useState<StopExecutionResult | null>(null);
  const [outcomes, setOutcomes] = useState<StopTicketOutcome[]>([]);
  const [confirmation, setConfirmation] = useState<StopConfirmationInput | null>(null);
  const [retried, setRetried] = useState(false);
  const [busyAction, setBusyAction] = useState<"stop" | "retry" | null>(null);
  const [notice, setNotice] = useState<{ tone: "alert" | "status"; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setError(null);
    setMode(null);
    setExecution(null);
    setOutcomes([]);
    setConfirmation(null);
    setRetried(false);
    setNotice(null);
    getStopPreview(itemId)
      .then((next) => { if (!cancelled) setPreview(next); })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => { cancelled = true; };
  }, [itemId]);

  if (error) return <div className="stop-panel" role="alert"><p>停止预览加载失败：{error}</p></div>;
  if (!preview) return <div className="stop-panel"><p className="muted">正在加载停止预览…</p></div>;

  const busy = busyAction !== null;

  const submit = async () => {
    if (!mode || busy) return;
    const input: StopConfirmationInput = {
      revision: preview.revision,
      mode,
      // The service binds the exact in-flight set even for "stop further dispatch", so a new
      // Ticket appearing before confirmation always forces a fresh preview.
      ticketIds: preview.inFlightTickets.map((ticket) => ticket.ticketId),
      confirmToken: preview.confirmToken,
    };
    setBusyAction("stop");
    setNotice(null);
    try {
      const result = await confirmStop(itemId, input);
      setConfirmation(input);
      setExecution(result.execution);
      setOutcomes(result.outcomes);
      setRetried(false);
      onDone?.();
    } catch (cause) {
      // A changed revision/set requires re-confirmation. The 409 carries the new server preview,
      // so the user sees the real new targets before choosing a scope again.
      if (cause instanceof ApiError && (cause.code === "STOP_CONFIRMATION_STALE" || cause.code === "NOTHING_TO_STOP")) {
        const body = cause.body as { preview?: StopPreview } | null;
        if (body?.preview) setPreview(body.preview);
        setMode(null);
        setConfirmation(null);
        setExecution(null);
        setOutcomes([]);
        setRetried(false);
      }
      setNotice({ tone: "alert", text: stopFailureText(cause) });
    } finally {
      setBusyAction(null);
    }
  };

  const retryableIds = outcomes
    .filter((outcome) => outcome.result === "failed" || outcome.result === "unknown")
    .map((outcome) => outcome.ticketId);
  const canRetry = confirmation?.mode === "stopIncludingInFlight" && retryableIds.length > 0;

  const retry = async () => {
    if (!confirmation || !canRetry || busy) return;
    const input = confirmation;
    setBusyAction("retry");
    setNotice(null);
    try {
      const result = await retryStop(itemId, input);
      const replacements = new Map(result.outcomes.map((outcome) => [outcome.ticketId, outcome]));
      const merged = outcomes.map((outcome) => replacements.get(outcome.ticketId) ?? outcome);
      setOutcomes(merged);
      // The retry response contains per-ticket receipts, not a new aggregate execution count.
      // Replace the old aggregate with a fresh server preview instead of inventing "all stopped".
      setExecution(null);
      setRetried(true);
      let fresh: StopPreview | null = null;
      try {
        fresh = await getStopPreview(itemId);
        setPreview(fresh);
      } catch {
        // Keep the last preview; the notice below explicitly avoids claiming all stopped.
      }
      const allReceiptsStopped = input.ticketIds.every(
        (ticketId) => merged.find((outcome) => outcome.ticketId === ticketId)?.result === "stopped",
      );
      if (fresh && fresh.inFlightTickets.length === 0 && allReceiptsStopped) {
        setNotice({
          tone: "status",
          text: "停止重试完成：逐票回执均已确认停止，最新预览没有在途工单。",
        });
      } else if (fresh) {
        setNotice({
          tone: "status",
          text: "停止重试已返回；仍存在未停止或待核对的工单，请按最新预览和逐票回执继续处理。",
        });
      } else {
        setNotice({
          tone: "alert",
          text: "停止重试已返回，但最新预览加载失败；请按逐票回执核对，不要视为全部停止。",
        });
      }
      onDone?.();
    } catch (cause) {
      setNotice({ tone: "alert", text: stopFailureText(cause) });
    } finally {
      setBusyAction(null);
    }
  };

  const furtherAvailable = preview.undispatchedStepIds.length > 0;
  const inFlightAvailable = preview.inFlightTickets.length > 0;
  const selectedAvailable = mode === "stopFurtherDispatch" ? furtherAvailable
    : mode === "stopIncludingInFlight" ? inFlightAvailable : false;

  return (
    <div className="stop-panel" role="group" aria-label="停止确认">
      <p><strong>{preview.itemTitle}</strong> <span className="tag">第 {preview.revision} 版</span></p>
      <p className="section-note">未派发步骤 {preview.undispatchedStepIds.length} 项 · 在途工单 {preview.inFlightTickets.length} 张</p>
      {preview.inFlightTickets.length > 0 && (
        <ul className="stop-inflight">
          {preview.inFlightTickets.map((ticket) => (
            <li key={ticket.ticketId}>
              {ticket.ticketId} · {RESULT_LABELS[ticket.state] ?? ticket.state}
              {ticket.externalRisk ? " · 含外部操作（不可撤销）" : ""}
            </li>
          ))}
        </ul>
      )}
      <fieldset className="stop-scope">
        <legend>停止范围</legend>
        <label>
          <input
            type="radio" name="stop-scope" disabled={!furtherAvailable}
            checked={mode === "stopFurtherDispatch"} onChange={() => setMode("stopFurtherDispatch")}
          />
          仅停止后续派发（未派发步骤 {preview.undispatchedStepIds.length} 项；在途工单保持原生命周期）
        </label>
        <label>
          <input
            type="radio" name="stop-scope" disabled={!inFlightAvailable}
            checked={mode === "stopIncludingInFlight"} onChange={() => setMode("stopIncludingInFlight")}
          />
          停止后续派发并请求停止在途工单（{preview.inFlightTickets.length} 张）
        </label>
      </fieldset>
      <button className="button" disabled={!selectedAvailable || !preview.canConfirm || busy} onClick={() => void submit()}>
        {busyAction === "stop" ? "正在停止…" : "确认停止"}
      </button>
      {!preview.canConfirm && <p className="section-note">没有可停止的步骤或工单。</p>}
      {notice && (
        <p className={notice.tone === "alert" ? "section-note" : "review-status"} role={notice.tone} aria-live="polite">
          {notice.text}
        </p>
      )}
      {(execution || retried) && (
        <div className="stop-result" role="status" aria-live="polite">
          <p>
            {execution
              ? execution.fullyCancelled
                ? "全部已停止。"
                : execution.ok
                  ? `已停止后续派发；仍有 ${execution.stillRunning} 项在执行。`
                  : `停止未执行：${execution.reason ?? "未知原因"}。`
              : "已提交停止重试，请以下方逐票回执和最新预览为准。"}
          </p>
          {outcomes.length > 0 && (
            <ul>
              {outcomes.map((outcome) => (
                <li key={outcome.ticketId}>
                  {outcome.ticketId} · {RESULT_LABELS[outcome.result] ?? outcome.result}
                  {outcome.note ? ` · 说明 ${outcome.note}` : ""}
                </li>
              ))}
            </ul>
          )}
          {canRetry && (
            <>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => void retry()}
              >
                {busyAction === "retry" ? "正在重试未确认工单…" : `重试未确认工单（${retryableIds.length}）`}
              </button>
              <p className="section-note">
                只重试回执为失败或未知、且仍在途的工单；“停止中”不会自动重试。
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
