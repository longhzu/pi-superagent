# P1-017 结果（runId: p1-017）

## 改动
- `packages/contracts/src/notification.ts`（新增）：`NOTIFICATION_CHANNELS`（panel/email/webhook）、`NOTIFICATION_RECEIPT_STATES`（QUEUED/SENT/FAILED/UNKNOWN）、`NotificationIntent`、`NotificationReceipt`、`NotificationRejection` DTO；从 index 导出。
- `apps/server/src/assistant/notification-intent.ts`（新增）：`notificationDedupKey`（target+fact+recipient+channel 的 sha256，无密钥）、`buildNotificationIntent`（校验 recipient/channel/fact/target，拒绝密钥形状入键）。
- `apps/server/src/assistant/notification-intent.test.ts`（新增）：7 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/contracts | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/notification-intent.test.ts | 0 | PASS（7 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1114 通过 / 4 跳过） |

## 验收判定
- 同 target+fact+recipient+channel → 同 key（重放稳定）。
- target/fact/recipient 变化 → key 变化。
- key 为 sha256 hex，不含密钥；密钥形状入键被拒绝。
- 缺 recipient/未知 channel/缺 fact/缺 target → 各自拒绝码。
- 有效 intent 的 id/key 稳定；每个 channel 均接受；不同 target 非同一 intent。
- 不实际发送、不接外部渠道（P1 仅契约与键）。

证据：p1-017.log、p1-017-fullserver.log

结论：P1-017 DONE。
