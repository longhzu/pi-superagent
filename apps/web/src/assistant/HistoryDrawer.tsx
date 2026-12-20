// P0-059: the in-page history drawer. Filtering, loading the next page, explicit "seen" and
// closing restore the focus. Scrolling to the bottom never marks anything read, and an old
// cursor is never stitched onto a new snapshot.

import { useEffect, useRef } from "react";
import type { WorkItemSummary } from "@superagent/contracts";

export interface HistoryDrawerState {
  open: boolean;
  title: string;
  items: WorkItemSummary[];
  total: number;
  nextCursor: string | null;
  loading: boolean;
  error: string | null;
}

const STATE_LABELS: Record<string, string> = {
  ACCEPTED: "已验收", CANCELLED: "已取消", NEEDS_YOU: "等你决定", BLOCKED: "受阻",
  ACTIVE: "处理中", QUEUED: "待开始",
};

export function HistoryDrawer({ state, onLoadMore, onMarkSeen, onClose, onOpenItem }: {
  state: HistoryDrawerState;
  onLoadMore: () => void;
  onMarkSeen: () => void;
  onClose: () => void;
  onOpenItem?: (itemId: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!state.open) {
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
      // P0-064: keep Tab inside the drawer while it is open.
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
    // Move focus into the drawer once it renders.
    const focusTarget = dialogRef.current?.querySelector<HTMLElement>("button") ?? null;
    focusTarget?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [state.open, onClose]);

  if (!state.open) return null;
  return (
    <div className="modal-backdrop" role="presentation">
      <div ref={dialogRef} className="modal history-drawer" role="dialog" aria-modal="true" aria-label={state.title}>
        <div className="section-heading">
          <h2>{state.title}</h2>
          <button className="icon-button" aria-label="关闭历史" onClick={onClose}>×</button>
        </div>
        {state.error && <p className="section-note" role="alert">{state.error}</p>}
        <p className="section-note">共 {state.total} 件，已显示 {state.items.length} 件。</p>
        <ul className="history-list">
          {state.items.map((item) => (
            <li key={item.id}>
              {onOpenItem
                ? <button className="button" onClick={() => onOpenItem(item.id)}>{item.title}</button>
                : <span>{item.title}</span>}
              <span className="tag">{STATE_LABELS[item.state] ?? item.state}</span>
              {item.done !== null && item.total !== null && <span>{item.done}/{item.total}</span>}
            </li>
          ))}
        </ul>
        <div className="modal-actions">
          {state.nextCursor && (
            <button className="button" disabled={state.loading} onClick={onLoadMore}>
              {state.loading ? "加载中…" : "加载下一页"}
            </button>
          )}
          <button className="button primary" onClick={onMarkSeen}>我看过了</button>
          <button className="button" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
