// P0-057: the real pending decisions for this actor. Clicking focuses the item detail; the
// frontend never decides whether something can be approved — the original clarify/approve
// endpoints stay the only way to act.

import type { WorkItemDecision } from "@superagent/contracts";

const KIND_LABELS: Record<string, string> = {
  clarification: "等你回答", approval: "等你批准", release: "等你发布",
};

export function DecisionList({ decisions, onOpenItem }: {
  decisions: WorkItemDecision[];
  onOpenItem?: (itemId: string) => void;
}) {
  if (decisions.length === 0) return null;
  return (
    <div className="assistant-decisions" aria-label="等你决定">
      <p><strong>另外有 {decisions.length} 件等你决定</strong></p>
      <ul>
        {decisions.map((decision) => (
          <li key={decision.decisionId}>
            <span>{decision.title}</span>
            <span className="tag">{KIND_LABELS[decision.kind] ?? decision.kind}</span>
            {onOpenItem && (
              <button className="button" title="打开详情去回答或批准" onClick={() => onOpenItem(decision.itemId)}>
                去处理
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
