# P0-027 结果（runId: p0-027）

## 改动
- `apps/server/src/assistant/work-item-backfill.ts`：新增 `runWorkItemReconciliation(store, {batchSize, yieldMs, onBatch})`——分批续跑回填（计划+独立工单），每批独立提交、批间让出事件循环、无模型/网络/派工；完成条件与 coverage 报告；空批停止防死循环。
- `apps/server/src/index.ts`：`app.listen` 之后后台启动对账（`void runWorkItemReconciliation(...)`），不阻塞读请求；批失败仅记录并保留 partial coverage，下次重启重试。
- 新增 `apps/server/src/assistant/work-item-reconciliation.test.ts`：5 组（分批完成+二次零新增、中断后续跑、游标与业务事件不回退、partial→retry→complete、独立工单对账不触生命周期）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（reconciliation） | 0 | PASS（5 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-027.log

结论：P0-027 DONE。
