// P2-006: the browser-side manual-open plan builder. Pure and display-only: it never builds a
// shell string, and paths with spaces or CJK stay as display or validated parameters.

import type { ReviewDescription } from "@superagent/contracts";

export interface ManualOpenPlan {
  description: string;
  steps: string[];
  directoryReference: string;
  candidateLabel: string;
}

export function buildManualOpenPlan(description: ReviewDescription): ManualOpenPlan {
  const candidateLabel = `${description.ticketId} @ ${description.finalHead.slice(0, 12)}`;
  const files = description.files.map((f) => f.path).join(", ") || "（无文件）";
  const descriptionText = [
    `目标 ${description.itemId} · 工单 ${description.ticketId}`,
    `项目 ${description.projectId} · 宿主 ${description.hostId} · 工作区 ${description.workspaceId}`,
    `候选 ${description.candidateKind} · base ${description.baseCommit.slice(0, 12)} · head ${description.finalHead.slice(0, 12)}`,
    description.finalTree ? `tree ${description.finalTree.slice(0, 12)}` : "tree（未提交候选）",
    `文件：${files}`,
  ].join("\n");
  const steps = [
    "打开 Arca（版本需与能力门一致）。",
    `在工作区 ${description.workspaceId} 打开候选 ${candidateLabel}。`,
    description.finalTree
      ? `核对 tree 为 ${description.finalTree.slice(0, 12)} 后再审阅。`
      : "这是未提交候选：核对工作区指纹后再审阅。",
    "逐行批注后复制批注草案，回到 Pi 粘贴导入。",
  ];
  return { description: descriptionText, steps, directoryReference: description.workspaceId, candidateLabel };
}
