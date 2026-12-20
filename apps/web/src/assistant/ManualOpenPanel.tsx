// P2-006: the manual-open fallback panel. It never runs a local command, never hands the admin
// session to Arca, and never shows a secret. The copied content carries no unauthorised file.

import { useState } from "react";
import type { ReviewDescription } from "@superagent/contracts";
import { buildManualOpenPlan } from "./manual-open-plan";

export function ManualOpenPanel({ description, onBack }: {
  description: ReviewDescription;
  onBack?: () => void;
}) {
  const plan = buildManualOpenPlan(description);
  const [copied, setCopied] = useState(false);

  const copyDescription = async () => {
    const text = `${plan.description}\n\n${plan.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="manual-open-panel" role="group" aria-label="手动打开审阅">
      <p><strong>手动打开审阅</strong> <span className="tag">{plan.candidateLabel}</span></p>
      <p className="section-note">能力门不足或连接器离线时，按以下步骤手动打开；Pi 不执行本机命令。</p>
      <pre className="manual-open-description">{plan.description}</pre>
      <ol className="manual-open-steps">
        {plan.steps.map((step, index) => <li key={index}>{step}</li>)}
      </ol>
      <p className="section-note">安全目录引用：{plan.directoryReference}</p>
      <div className="manual-open-actions">
        <button className="button" onClick={copyDescription}>复制审阅描述与步骤</button>
        {onBack && <button className="button" onClick={onBack}>回到 Pi 证据页</button>}
      </div>
      {copied && <p role="status" aria-live="polite">已复制。</p>}
    </div>
  );
}
