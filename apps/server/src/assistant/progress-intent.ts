// P0-010: local, reproducible classification of progress/history questions. Deterministic only:
// no model calls, no writes, no approvals. Mixed query+execution and plain chat fall back to the
// normal assistant path. "好/可以/继续" is never an approval.

export type ProgressIntentKind =
  | "progress"          // 做到哪了 / 进度如何
  | "today"             // 今天做了什么
  | "lastWeek"          // 上周完成了哪些
  | "itemHistory"       // 查某目标历史
  | "needsTarget"       // 明确查询但无目标且有多个候选 -> 服务层返回带标题选项
  | "notProgress";      // 普通聊天 / 混合执行 / 空文本

export interface ProgressIntent {
  kind: ProgressIntentKind;
  /** Which period the query asks about, when applicable. */
  period: "today" | "week" | "lastWeek" | "month" | null;
  /** Explicit target title/ID mentioned by the user, when any. */
  target: string | null;
  /** True when the message also asks for execution (cancel/create/approve...), so split and confirm. */
  mixedExecution: boolean;
  /** Why this classification was chosen, for the UI and tests. */
  reason: string;
}

const EXECUTION_HINTS = [
  /取消/, /停止/, /建一个|新建|创建/, /批准|审批/, /重跑|重新执行/, /发布/, /合并/,
  /\bcancel\b/i, /\bstop\b/i, /\bcreate\b/i, /\bapprove\b/i,
];
const APPROVAL_WORDS = /^(好|好的|可以|行|嗯|ok|okay|继续|确认|同意)[。！!]?$/i;

function extractTarget(text: string): string | null {
  const quoted = text.match(/[「『"']([^」』"']{1,80})[」』"']/);
  if (quoted) return quoted[1]!;
  const marker = text.match(/(?:目标|任务|工单)\s*[「『"']?([^」』"'\s，。！？]{1,80})/);
  return marker ? marker[1]! : null;
}

/** Classify one message. Pure and table-testable; conservative fallback wins over guessing. */
export function classifyProgressIntent(rawText: string): ProgressIntent {
  const text = rawText.trim();
  if (text.length === 0) {
    return { kind: "notProgress", period: null, target: null, mixedExecution: false, reason: "empty text" };
  }
  if (APPROVAL_WORDS.test(text)) {
    return { kind: "notProgress", period: null, target: null, mixedExecution: false, reason: "plain confirmation word, not an approval" };
  }

  const mixedExecution = EXECUTION_HINTS.some((re) => re.test(text));
  const target = extractTarget(text);

  // 1. History of an explicit target: 查/看 … 的历史/记录/经过/时间线, or 目标 X 的历史.
  const historyWords = /历史|记录|经过|时间线|做过什么|干过什么/.test(text);
  if ((historyWords && target) || /(查|看|查看|查询)[^？?]{0,30}历史/.test(text)) {
    return {
      kind: "itemHistory", period: null, target, mixedExecution,
      reason: target ? "explicit target with a history query" : "history query without a clear target",
    };
  }

  // 2. Period-bounded history: 今天做了什么 / 上周完成了哪些 / 本周 / 本月.
  const historyQuery = /做了什么|完成了哪些|做了哪些|完成了什么|干成了什么/.test(text);
  if (historyQuery) {
    if (/上周|上一周|last\s*week/i.test(text)) {
      return { kind: "lastWeek", period: "lastWeek", target, mixedExecution, reason: "last-week completion question" };
    }
    if (/今天|今日|today/i.test(text)) {
      return { kind: "today", period: "today", target, mixedExecution, reason: "today's work question" };
    }
    if (/本周|这周|这一周|this\s*week/i.test(text)) {
      return { kind: "today", period: "week", target, mixedExecution, reason: "this-week work question" };
    }
    if (/这个月|本月|this\s*month/i.test(text)) {
      return { kind: "today", period: "month", target, mixedExecution, reason: "this-month work question" };
    }
    return { kind: "needsTarget", period: null, target, mixedExecution, reason: "history question with no period and no target" };
  }

  // 3. Progress of the current focus or an explicit target.
  const progressQuery = /进度|做到哪|进展|怎么样了|完成了多少|干到哪|状况如何|how\s*is\s*progress/i.test(text);
  if (progressQuery) {
    if (/今天|今日|today/i.test(text)) {
      return { kind: "progress", period: "today", target, mixedExecution, reason: "progress question bounded to today" };
    }
    if (/上周|last\s*week/i.test(text)) {
      return { kind: "progress", period: "lastWeek", target, mixedExecution, reason: "progress question bounded to last week" };
    }
    return {
      kind: target ? "progress" : "needsTarget",
      period: null, target, mixedExecution,
      reason: target ? "progress question with an explicit target" : "progress question without a target; multiple candidates need a choice",
    };
  }

  if (mixedExecution) {
    return { kind: "notProgress", period: null, target, mixedExecution: true, reason: "execution request without a progress question" };
  }
  return { kind: "notProgress", period: null, target, mixedExecution: false, reason: "plain chat" };
}
