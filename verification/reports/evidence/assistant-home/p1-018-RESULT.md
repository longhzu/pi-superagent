# P1-018 结果（runId: p1-018）

## 改动
- 迁移 **v30**（`apps/server/src/store/schema.ts`）：`notification_outbox` 表（id/dedup_key UNIQUE/recipient/channel/target_item_id/target_ticket_id/fact_id/kind/state/created_at）+ state 索引。
- `apps/server/src/store/store.ts`：`enqueueNotification`（调用方事务内写入，唯一 dedup key 使重复事实单条；回滚随事实消失）、`listNotificationOutbox`、`markNotificationOutboxState`（回执不产生第二意图）。
- `apps/server/src/store/notification-outbox.test.ts`（新增）：5 测试。
- `work-item-schema.test.ts`：v30 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/store/notification-outbox.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1119 通过 / 4 跳过） |

## 验收判定
- 业务提交 → 消息可见（QUEUED）。
- 事务回滚 → 消息随事实消失（0 条）。
- 重复事实 → 单条消息（duplicate=true，同 id）。
- 回执标记 SENT/FAILED，不产生第二意图；二次标记 no-op。
- 消息体无密钥形状值。
- 不在业务事务内同步发送（仅入箱）。

证据：p1-018.log、p1-018-fullserver.log

结论：P1-018 DONE。
