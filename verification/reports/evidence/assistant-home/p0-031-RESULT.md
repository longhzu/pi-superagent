# P0-031 结果（runId: p0-031）

## 改动
- 新增 `apps/server/src/assistant/work-item-projector.ts`：`projectWorkItem(store, itemId, pendingDecisionCount=0)`——单次批量读（票映射一条查询、任务状态一条 IN 查询、事件流一条读取，无 N+1）；归一化事实 → `resolveWorkItemStatus` 唯一状态 + 阻碍明细 + runningCount；pendingDecisionCount 只来自调用方的真实可操作项（WAITING_INPUT/WAITING_TRIGGER 不自动算用户待办）；取消在途保留计数与"仍有 N 项在执行"；整体验收缺口如实报告；证据引用为 `<itemId>/event/<seq>` 安全形式（无绝对路径）。
- 新增 `apps/server/src/assistant/work-item-projector.test.ts`（与 P0-032 共用 11 组，见 p0-032 记录）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：取消在途判定过严（要求 runningAfterCancel=0 才算 cancelled）；改为存在 plan_cancelled 即 cancelled，由状态函数决定 note |
| 重跑 projector | 0 | PASS（11 通过，含 P0-032 用例） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-031-032.log

结论：P0-031 DONE。
