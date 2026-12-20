# P0-022 结果（runId: p0-022）

## 改动
- `apps/server/src/store/store.ts`：新增 `getWorkItemReadCursor(actor, scopeKey)` 与 `advanceWorkItemReadCursor(actor, scopeKey, seenSeq, maxAllowedSeq)`——只升不降、上限不超过 snapshot 已展示值、同值幂等、乱序旧请求无副作用、actor/scope 隔离、校验输入。GET 路径不触碰游标（查询层在后续任务接入）。
- 新增 `apps/server/src/store/work-item-reads.test.ts`：7 组（首写前进、回退无效、超上界截断、跨 actor/scope 隔离、业务事件不动游标、非法输入、重启保留）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（work-item-reads.test.ts） | 0 | PASS（7 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-022.log

结论：P0-022 DONE（网络校验在 P0-048 接入）。
