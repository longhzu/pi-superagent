# P1-019 结果（runId: p1-019）

## 改动
- `apps/server/src/assistant/notification-dispatch.ts`（新增）：`dispatchOutbox`（幂等派发，SENT 跳过，逐消息回执）、`retryFailedNotifications`（FAILED 重新入队不重复意图）。无适配器的渠道保持 QUEUED 不静默丢弃。
- `apps/server/src/assistant/notification-dispatch.test.ts`（新增）：5 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/notification-dispatch.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1124 通过 / 4 跳过） |

## 验收判定
- 同一消息派发两次 → 仅一次投递（第二次 dispatched=0）。
- 一渠道失败不影响另一渠道回执（panel SENT / email FAILED 各自保留）。
- FAILED 可见且可重试，重试不重复意图（单条消息）。
- 无适配器渠道保持 QUEUED，不静默丢弃。
- 相同未读意图在入箱时合并（唯一 dedup key → 单条）。
- P1 仅 Panel 与配置 stub，无真实邮件/webhook；无重试风暴。

证据：p1-019.log、p1-019-fullserver.log

结论：P1-019 DONE。
