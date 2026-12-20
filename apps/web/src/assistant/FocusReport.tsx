// P0-056: the current focus card. Every field comes from the server focus DTO; missing fields
// are shown as "not verified", never as 0 or done. Colors are never the only signal.

import type { WorkItemHomeResponse } from "@superagent/contracts";

const STATE_LABELS: Record<string, string> = {
  ACCEPTED: "已验收", CANCELLED: "已取消", NEEDS_YOU: "等你决定", BLOCKED: "受阻",
  ACTIVE: "处理中", QUEUED: "待开始",
};

export function FocusReport({ home, onOpenItem }: {
  home: WorkItemHomeResponse;
  onOpenItem?: (itemId: string) => void;
}) {
  const focus = home.focus;
  if (!focus) {
    return (
      <div className="assistant-focus assistant-focus-empty">
        <p className="muted">还没有任务。可以直接在下方输入，或用 /task、/plan 建单。</p>
      </div>
    );
  }
  const parallelNote = home.counts
    ? `处理中 ${home.counts.active} 件 · 等你决定 ${home.counts.needsYou} 件`
    : null;
  return (
    <div className="assistant-focus" aria-label="当前焦点">
      <p>
        <strong>{focus.title}</strong>
        {onOpenItem && (
          <button className="button" title="打开目标详情" onClick={() => onOpenItem(focus.id)}>详情</button>
        )}
        <span className="tag">{STATE_LABELS[focus.state] ?? focus.state}</span>
      </p>
      <p className="section-note">
        {focus.done !== null && focus.total !== null
          ? `已验收 ${focus.done}/${focus.total} 步`
          : "步骤进度尚未核实"}
        {focus.phase ? ` · ${focus.phase}` : ""}
      </p>
      {focus.currentAction ? <p>正在做：{focus.currentAction}</p> : <p className="section-note">正在做：尚未核实</p>}
      {focus.nextAction ? <p>下一步：{focus.nextAction}{focus.nextActor ? `（${focus.nextActor}）` : ""}</p> : null}
      {focus.lastFact
        ? <p className="section-note">最后事实：{focus.lastFact}{focus.factAt ? ` · ${new Date(focus.factAt).toLocaleString("zh-CN")}` : ""}</p>
        : <p className="section-note">最后事实：尚未核实</p>}
      {focus.blockers.length > 0 && <p className="section-note">阻碍：{focus.blockers.join("；")}</p>}
      {focus.note && <p className="section-note">{focus.note}</p>}
      {parallelNote && <p className="section-note">{parallelNote}</p>}
      {focus.evidenceRefs.length > 0 && (
        <p className="section-note">依据：{focus.evidenceRefs.join("、")}</p>
      )}
    </div>
  );
}
