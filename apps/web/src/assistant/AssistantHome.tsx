// P0-055..060: the new assistant home, mounted in place of the old report block when
// PI_SUPERAGENT_ASSISTANT_HOME_V2=1 and the assistant master flag is on. Everything on screen
// comes from the server DTOs through the read-only state model; no client-side statistics.

import { useCallback } from "react";
import { RefreshCw } from "lucide-react";
import { useAssistantHome } from "./use-assistant-home";
import { FocusReport } from "./FocusReport";
import { DecisionList } from "./DecisionList";
import { MetricSummary, type MetricKey } from "./MetricSummary";
import { HistoryDrawer, type HistoryDrawerState } from "./HistoryDrawer";
import { EvidenceDrawer } from "./EvidenceDrawer";

const DRILL_METRICS: Record<MetricKey, { metric: "created" | "accepted" | "participated" | "current"; state?: string }> = {
  created: { metric: "created" },
  accepted: { metric: "accepted" },
  participated: { metric: "participated" },
  active: { metric: "current", state: "ACTIVE" },
  needsYou: { metric: "current", state: "NEEDS_YOU" },
  blocked: { metric: "current", state: "BLOCKED" },
};

export function AssistantHome({ scopeKey, projectId, sessionId, actor, onOpenTicket }: {
  scopeKey: string;
  projectId?: string;
  sessionId?: string;
  actor?: string;
  onOpenTicket?: (ticketId: string) => void;
}) {
  const { state, refresh, drill, loadMore, openItem, closeDetail, markSeen } = useAssistantHome({
    scopeKey,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(actor !== undefined ? { actor } : {}),
  });

  const onDrill = useCallback((key: MetricKey) => {
    const target = DRILL_METRICS[key];
    drill({ metric: target.metric, period: "today", role: key === "participated" ? "participant" : "owner", ...(target.state !== undefined ? { state: target.state } : {}) });
  }, [drill]);

  const historyState: HistoryDrawerState = {
    open: state.list !== null && (state.listQuery?.metric !== "current" || state.listQuery?.state !== undefined),
    title: state.listQuery
      ? (state.listQuery.state ? `${state.listQuery.state} 清单` : `${state.listQuery.metric} 清单`)
      : "清单",
    items: state.list?.items ?? [],
    total: state.list?.total ?? 0,
    nextCursor: state.list?.nextCursor ?? null,
    loading: state.status === "loading",
    error: state.error,
  };

  return (
    <section className="section-block assistant-report" aria-label="助理首页">
      <div className="section-heading">
        <h2>助理汇报</h2>
        <span className="tag enabled">新版首页 · 自动刷新</span>
      </div>
      <div role="status" aria-live="polite">
        {state.status === "stale" && (
          <p className="section-note">数据已过期，正在重新同步{state.lastSyncedAt ? `（最后成功：${new Date(state.lastSyncedAt).toLocaleString("zh-CN")}）` : ""}。</p>
        )}
        {state.status === "offline" && (
          <p className="section-note">连接中断，显示最后结果{state.lastSyncedAt ? `（${new Date(state.lastSyncedAt).toLocaleString("zh-CN")}）` : ""}。</p>
        )}
        {state.error && <p className="section-note" role="alert">{state.error}</p>}
      </div>
      {state.home && (
        <>
          <FocusReport home={state.home} onOpenItem={openItem} />
          <MetricSummary counts={state.home.counts} onDrill={onDrill} />
          <DecisionList decisions={state.home.decisions} onOpenItem={openItem} />
          {state.home.coverage !== "complete" && (
            <p className="section-note">数据范围：部分回填完成（{state.home.coverage}），历史可能不完整。</p>
          )}
        </>
      )}
      {!state.home && <p className="muted">正在整理首页…</p>}
      <div className="assistant-home-actions">
        <button className="button" title="立即同步首页" onClick={() => refresh()}>
          <RefreshCw size={14} />刷新
        </button>
      </div>
      <HistoryDrawer
        state={historyState}
        onLoadMore={loadMore}
        onMarkSeen={markSeen}
        onClose={() => drill({ metric: "current", period: "today", role: "owner" })}
        onOpenItem={openItem}
      />
      <EvidenceDrawer
        detail={state.detail}
        loading={state.detailLoading}
        error={state.detailError}
        onClose={closeDetail}
        {...(onOpenTicket !== undefined ? { onOpenTicket } : {})}
      />
    </section>
  );
}
