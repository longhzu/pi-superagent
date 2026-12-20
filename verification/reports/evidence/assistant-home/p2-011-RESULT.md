# P2-011 结果（runId: p2-011）

## 改动
- `apps/server/src/assistant/feedback-submit.ts`（新增）：`submitFeedback` 经既有 Pi ticket input 路径（receiveFollowUp）提交一份带 note 来源与候选版本的不可信反馈；稳定 dedupKey 绑定 item+candidate+notes+actor；过期候选拒绝；空包含集拒绝；记录 feedback_submitted 事实；Arca done 不写 DELIVERED。
- `apps/server/src/assistant/feedback-submit.test.ts`（新增）：5 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/feedback-submit.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1193 通过 / 4 跳过） |

## 验收判定
- 确认一次 → 一份 input（绑定 item/revision/notes）；重复/双击幂等（无第二 input，事件不重复）。
- 过期候选 → expired_candidate 拒绝，零事件。
- 空包含集 → no_included_entries 拒绝。
- Arca done 不写 DELIVERED（票状态不变）。
- 不绕过原审批/合同/预算；不自动发布/合并；不改 Arca 冻结副本。
- 返工绑定原 item/revision/note（sourceMetadata）。

证据：p2-011.log、p2-011-fullserver.log

结论：P2-011 DONE。
