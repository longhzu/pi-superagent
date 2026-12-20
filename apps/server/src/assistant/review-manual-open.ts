// P2-006: a manual-open fallback that never executes a shell (03-ATOMIC-TASKS.md P2-006).
// When the capability gate fails or the connector is offline, Pi produces a read-only review
// description, copyable fixed open steps and a safe directory reference. Paths with spaces or
// CJK are display-only or validated parameters, never concatenated into a shell string.

import type { ReviewDescription } from "@superagent/contracts";

export interface ManualOpenPlan {
  /** The read-only review description the user can copy. */
  description: string;
  /** Fixed, copyable steps to open the review in Arca manually. */
  steps: string[];
  /** A safe directory reference; never a shell string. */
  directoryReference: string;
  /** The candidate identity the user must confirm before opening. */
  candidateLabel: string;
}

/** Quote a path for display only: never builds a shell command line. */
function displayPath(path: string): string {
  return path;
}

export function buildManualOpenPlan(description: ReviewDescription): ManualOpenPlan {
  const fingerprint = description.workspaceFingerprint ?? null;
  const candidateLabel = description.candidateKind === "uncommitted" && fingerprint
    ? `${description.ticketId} @ fp ${fingerprint.slice(0, 12)} · head ${description.finalHead.slice(0, 12)}`
    : `${description.ticketId} @ ${description.finalHead.slice(0, 12)}`;
  const files = description.files.map((f) => displayPath(f.path)).join(", ") || "（无文件）";
  const description_text = [
    `目标 ${description.itemId} · 工单 ${description.ticketId}`,
    `项目 ${description.projectId} · 宿主 ${description.hostId} · 工作区 ${description.workspaceId}`,
    `候选 ${description.candidateKind}${description.candidateKind === "uncommitted" ? "（未提交候选）" : ""} · base ${description.baseCommit.slice(0, 12)} · head ${description.finalHead.slice(0, 12)}`,
    ...(description.finalTree
      ? [`tree ${description.finalTree.slice(0, 12)}`]
      : [
          `base tree ${description.baseTree?.slice(0, 12) ?? "（缺失）"}`,
          `workspace fingerprint ${fingerprint ?? "（缺失）"}`,
        ]),
    `文件：${files}`,
  ].join("\n");
  const steps = [
    "打开 Arca（版本需与能力门一致）。",
    `在工作区 ${description.workspaceId} 打开候选 ${candidateLabel}。`,
    description.finalTree
      ? `核对 tree 为 ${description.finalTree.slice(0, 12)} 后再审阅。`
      : `这是未提交候选：核对工作区指纹 ${fingerprint?.slice(0, 12) ?? "（缺失）"} 后再审阅。`,
    "逐行批注后复制批注草案，回到 Pi 粘贴导入。",
  ];
  return {
    description: description_text,
    steps,
    directoryReference: displayPath(description.workspaceId),
    candidateLabel,
  };
}
