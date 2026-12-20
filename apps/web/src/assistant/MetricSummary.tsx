// P0-058: the period statistics row. Clicking a number opens the list filtered to the same
// collection; the frontend never adds, rounds or re-filters. A failed query is not a zero.

import type { WorkItemCounts } from "@superagent/contracts";

export type MetricKey = "created" | "accepted" | "participated" | "active" | "needsYou" | "blocked";

const METRIC_LABELS: Record<MetricKey, string> = {
  created: "新交代", accepted: "已验收", participated: "参与",
  active: "处理中", needsYou: "等你决定", blocked: "受阻",
};

export function MetricSummary({ counts, failed, onDrill }: {
  counts: WorkItemCounts | null;
  failed?: boolean;
  onDrill?: (key: MetricKey) => void;
}) {
  if (failed) {
    return <p className="section-note" role="alert">统计查询失败，显示的不是 0；请重试或稍后再试。</p>;
  }
  if (!counts) return <p className="muted">统计尚未就绪。</p>;
  const keys: MetricKey[] = ["created", "accepted", "participated", "active", "needsYou", "blocked"];
  return (
    <div className="metric-row" aria-label="期间统计">
      {keys.map((key) => (
        <button
          key={key}
          className="metric metric-button"
          title={`查看${METRIC_LABELS[key]}的清单`}
          onClick={() => onDrill?.(key)}
        >
          <strong>{counts[key]}</strong>
          <span>{METRIC_LABELS[key]}</span>
        </button>
      ))}
    </div>
  );
}
