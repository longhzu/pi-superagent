# P0-023 结果（runId: p0-023）

## 改动
- 新增 `apps/server/src/assistant/work-item-backfill.ts`：`backfillWorkItems(store, {batchSize, maxPlans})`——分批续跑为旧 `assistant_plans` 建立目标、首版与 plan 映射；原话仅在会话恰有一条用户消息时可证明，否则写 `history_summary` 事件并留 originalRequest=null（模型摘要不冒充原话）；不按标题/相邻时间合并；重复运行结果一致；报告 processed/created/existing/historySummary/complete/resumeAfterPlanId。
- 新增 `apps/server/src/assistant/work-item-backfill.test.ts`：6 组（可证明原话、不可证明标历史摘要、幂等、分批断点续跑、旧表/计划状态/步骤/事件不变、同标题不合并）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：夹具 FK 顺序（先删子表再删 work_items）；重写 unbindPlan 后修复 |
| 重跑 test | 0 | PASS（6 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-023.log

结论：P0-023 DONE。步骤 Ticket 补挂与独立工单回填在 P0-024/025。
