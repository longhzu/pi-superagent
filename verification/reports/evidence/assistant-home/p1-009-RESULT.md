# P1-009 结果（runId: p1-009）

## 改动
- `apps/server/src/assistant/stop-inflight.ts`（新增）：`executeStopInFlight(store, confirmation, actor, stopTicket)`——只对确认集合调用既有停止路径（注入的 Scheduler.cancel/Worker 适配器）；越权 actor 零调用；已终态票报事实不假装停止；一票失败不中止其他；逐票记录 ticket_stop_receipt（唯一 source id）。
- `apps/server/src/assistant/stop-inflight.test.ts`（新增）：5 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/stop-inflight.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1074 通过 / 4 跳过） |

## 验收判定
- 调用集合与确认集合完全一致（多票一成一败，失败不中止其他）。
- Worker 不响应 → unknown（不写成 stopped）。
- 已终态票（DELIVERED）→ unknown + already_delivered，不重复停止。
- 越权 actor → 适配器零调用，全部 failed。
- 重放 → 回执不重复（唯一 source id）。
- 不直接改终态假装停止；外部副作用只报告事实。

证据：p1-009.log、p1-009-fullserver.log

结论：P1-009 DONE。
