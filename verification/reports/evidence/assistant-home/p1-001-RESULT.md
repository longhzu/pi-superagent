# P1-001 结果（runId: p1-001）

## 改动
- `packages/contracts/src/goal-ambiguity.ts`（新增）：`GOAL_AMBIGUITY_RESULTS`、`GOAL_AMBIGUITY_DIMENSIONS`、`GoalAmbiguityVerdict` DTO；从 index 导出。
- `apps/server/src/assistant/goal-ambiguity.ts`（新增）：规则型、可重放的 `classifyGoal`。输入目标+可选项目上下文，输出 `clear/ambiguous/unsafe` + 歧义时一条聚焦问题。维度：dataScope/externalSend/mergeOrPublish/multipleCandidates/destructiveScope/emptyGoal。破坏性读数一律 `unsafe`（question=null），不自动选单一解释；委托词（随便/你决定）强制 ambiguous；问题一次只问一个决策。
- `apps/server/src/assistant/goal-ambiguity.test.ts`（新增）：表驱动判定向量 + 不确定样本不返回 clear + 单问题 + 可重放 + 破坏性不自动选。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/contracts | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/goal-ambiguity.test.ts | 0 | PASS（6 通过） |
| npm.cmd run typecheck --workspace @superagent/server / web | 0 | 通过 |
| npm.cmd run test --workspace @superagent/contracts | 0 | PASS（7 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1031 通过 / 4 跳过，+6 新增） |

## 判定向量样例
- clear：把订单导出为 CSV 文件 / 统计上周的退款金额
- ambiguous：把所有订单导出 / 把结果发送给大家 / 合并这些分支 / 两个同名任务 / 随便选一个
- unsafe：删除全部数据 / 清空 / 覆盖一下（破坏性，question=null）

证据：p1-001.log、p1-001-fullserver.log、p1-001-contracts.log

结论：P1-001 DONE。
