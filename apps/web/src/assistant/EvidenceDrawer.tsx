// P0-060: the detail and evidence drawer. Details load on demand through the authenticated
// endpoint; the browser never builds local paths, never shows model reasoning or full logs,
// and a GET never re-runs acceptance. Withdrawn evidence shows "已撤回", never as current.

import { useEffect, useRef } from "react";
import type { WorkItemDetailResponse } from "@superagent/contracts";
import { StopPanel } from "./StopPanel";
import { ReviewFeedbackPanel } from "./ReviewFeedbackPanel";

const STATE_LABELS: Record<string, string> = {
  ACCEPTED: "已验收", CANCELLED: "已取消", NEEDS_YOU: "等你决定", BLOCKED: "受阻",
  ACTIVE: "处理中", QUEUED: "待开始",
};

export function EvidenceDrawer({ detail, loading, error, onClose, onOpenTicket }: {
  detail: WorkItemDetailResponse | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onOpenTicket?: (ticketId: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const isOpen = detail !== null || loading || error !== null;
  useEffect(() => {
    if (!isOpen) {
      // P0-064: closing restores focus to the element that opened the drawer.
      if (previouslyFocused.current) {
        previouslyFocused.current.focus();
        previouslyFocused.current = null;
      }
      return;
    }
    previouslyFocused.current = document.activeElement as HTMLElement | null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
      if (event.key === "Tab" && dialogRef.current) {
        const focusables = dialogRef.current.querySelectorAll<HTMLElement>("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])");
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener("keydown", onKey);
    const focusTarget = dialogRef.current?.querySelector<HTMLElement>("button") ?? null;
    focusTarget?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;
  return (
    <div className="modal-backdrop" role="presentation">
      <div ref={dialogRef} className="modal evidence-drawer" role="dialog" aria-modal="true" aria-label="目标详情与依据">
        <div className="section-heading">
          <h2>{detail ? detail.item.title : "目标详情"}</h2>
          <button className="icon-button" aria-label="关闭详情" onClick={onClose}>×</button>
        </div>
        {loading && <p className="muted">正在加载详情…</p>}
        {error && <p className="section-note" role="alert">{error}</p>}
        {detail && (
          <>
            <p>
              <span className="tag">{STATE_LABELS[detail.item.state] ?? detail.item.state}</span>
              {detail.item.done !== null && detail.item.total !== null && <span>已验收 {detail.item.done}/{detail.item.total} 步</span>}
              {detail.item.note && <span>{detail.item.note}</span>}
            </p>
            {detail.originalRequest && <p className="section-note">原话：{detail.originalRequest}</p>}
            {detail.revision && <p className="section-note">当前修订 {detail.revision.revision}：{detail.revision.goal}</p>}
            {detail.item.blockers.length > 0 && (
              <p className="section-note">阻碍：{detail.item.blockers.join("；")}</p>
            )}
            {detail.steps.length > 0 && (
              <>
                <p><strong>必要步骤</strong></p>
                <ol>
                  {detail.steps.map((step) => (
                    <li key={step.stepId}>
                      {step.title} · {step.done ? "已验收" : "未完成"}
                      {step.ticketIds.map((ticketId) => (
                        onOpenTicket
                          ? <button key={ticketId} className="ticket-chip" onClick={() => onOpenTicket(ticketId)}>工单 {ticketId}</button>
                          : <span key={ticketId}>工单 {ticketId}</span>
                      ))}
                    </li>
                  ))}
                </ol>
              </>
            )}
            {detail.activities.length > 0 && (
              <>
                <p><strong>时间线</strong></p>
                <ul>
                  {detail.activities.map((activity) => (
                    <li key={activity.seq}>
                      {new Date(activity.at).toLocaleString("zh-CN")} · {activity.kind}
                      {activity.actor ? ` · ${activity.actor}` : ""}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {detail.evidence.length > 0 && (
              <>
                <p><strong>依据</strong></p>
                <ul>
                  {detail.evidence.map((ref) => (
                    <li key={ref.ref}>
                      {ref.ref} · {ref.valid ? "有效" : "已撤回"} · {new Date(ref.at).toLocaleString("zh-CN")}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {detail.evidence.length === 0 && <p className="section-note">暂无可核实的依据。</p>}
            <ReviewFeedbackPanel
              key={detail.item.id}
              itemId={detail.item.id}
              {...(onOpenTicket ? { onOpenTicket } : {})}
            />
            <StopPanel itemId={detail.item.id} />
          </>
        )}
        <div className="modal-actions">
          <button className="button" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
