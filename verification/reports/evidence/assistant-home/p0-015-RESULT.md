# P0-015 结果（runId: p0-015）

## 改动
- `apps/server/src/store/store.ts`：
  - `receiveEvent` 建单事务末尾：当事件 metadata 携带可信内部 `planId`/`stepId` 时，同事务调用 `bindPlanStepTicket`。
  - 新增 `bindPlanStepTicket`：从数据库重新校验 plan 存在、plan 项目与事件项目一致、step 属于该 plan；按 plan 的最新 revision 写入 work_item_tickets（role=step，attempt 按同步骤计数+1，唯一约束防重复）并写一条 `ticket_bound` work_item 事件（source_kind=plan_step，source_id 含 plan/step/attempt）。重放发现既有映射即返回；legacy 无 revision 的计划不猜、留空（P0-024 隔离）。
- 新增 `apps/server/src/store/work-item-binding.test.ts`：6 组（正常绑定、事件重放同一 Ticket 一条映射、submit 后崩溃重试恢复、伪造 plan/step/跨项目拒绝且无映射、两步各自映射、legacy 计划不猜）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：两处 `as unknown` 换行被 ASI 截断（TS1434）；合并同行后修复 |
| 重跑 test（work-item-binding + work-item-plan + work-items-store + store/assistant-orchestrator + src/assistant） | 0 | PASS（108 通过，含既有编排/服务测试） |
| typecheck --workspace @superagent/server | 0 | PASS |

说明：编排器已经通过 `metadata:{planId,stepId,stepKey}` 传递可信内部上下文（既有代码），本任务只在 Store 侧校验与绑定，未改编排状态机。

证据：p0-015.log

结论：P0-015 DONE。
