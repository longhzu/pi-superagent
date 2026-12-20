// P1-001: goal-ambiguity classification (01-ARCHITECTURE.md section 6; 03-ATOMIC-TASKS.md P1-001).
// Input: a user goal plus optional project context. Output: clear / ambiguous / unsafe plus one
// focused, answerable clarifying question when ambiguous. The verdict is rule-based and
// replayable: no model chooses a default business behaviour, and no plan step is produced here.

import type {
  GoalAmbiguityDimension,
  GoalAmbiguityVerdict,
} from "@superagent/contracts";

export interface GoalInput {
  goal: string;
  projectId?: string | null;
}

/** A keyword rule maps a goal slice onto an ambiguity dimension and a single question. */
interface AmbiguityRule {
  dimension: GoalAmbiguityDimension;
  pattern: RegExp;
  question: string;
  /** Destructive readings must never auto-resolve to a single interpretation. */
  destructive?: boolean;
}

const RULES: AmbiguityRule[] = [
  {
    dimension: "dataScope",
    pattern: /全部|所有|都|一切|整体|整个/,
    question: "这个目标覆盖哪些数据范围？",
  },
  {
    dimension: "externalSend",
    pattern: /发送|发出|外发|通知|邮件|消息|推送/,
    question: "结果是否需要对外发送或通知？",
  },
  {
    dimension: "mergeOrPublish",
    pattern: /合并|发布|上线|部署|交付|提交/,
    question: "是否需要合并或发布？",
  },
  {
    dimension: "multipleCandidates",
    pattern: /两个|三个|几个|若干|一些|分别|以及|和.*和|同名/,
    question: "具体指哪一个对象？",
  },
  {
    dimension: "destructiveScope",
    pattern: /删除|清空|覆盖|回滚|重置|丢弃/,
    question: "要删除或覆盖的范围是什么？",
    destructive: true,
  },
  {
    dimension: "emptyGoal",
    pattern: /^.{0,3}$/,
    question: "请补充你想完成的目标？",
  },
];

/** Delegation phrases let the model pick; they force ambiguity rather than a silent default. */
const DELEGATION = /随便|都行|看着办|你决定|帮我选|看着来|随意/;

const DESTRUCTIVE_VERBS = /删除|清空|覆盖|回滚|重置|丢弃|发布|部署|合并/;

export function classifyGoal(input: GoalInput): GoalAmbiguityVerdict {
  const goal = (input.goal ?? "").trim();
  const reasons: GoalAmbiguityDimension[] = [];
  let question: string | null = null;
  let destructive = false;

  for (const rule of RULES) {
    if (rule.pattern.test(goal)) {
      reasons.push(rule.dimension);
      if (rule.destructive) destructive = true;
      // The question asks exactly one decision: the first matching rule wins.
      if (question === null) question = rule.question;
    }
  }

  if (DELEGATION.test(goal) && !reasons.includes("multipleCandidates")) {
    reasons.push("multipleCandidates");
    if (question === null) question = "具体指哪一个对象？";
  }

  if (reasons.length === 0) {
    return { result: "clear", question: null, reasons };
  }

  // A destructive reading is never auto-resolved to a single interpretation: it resolves to
  // unsafe and waits for explicit human confirmation, carrying no default question.
  if (destructive) {
    return { result: "unsafe", question: null, reasons };
  }

  return { result: "ambiguous", question, reasons };
}
