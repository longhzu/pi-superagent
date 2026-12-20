# P1-007 结果（runId: p1-007）

## 改动
- 迁移 **v27**（`apps/server/src/store/schema.ts`）：`stop_confirmations` 表（id/item_id/revision/mode/ticket_ids_json/confirm_token/actor/created_at）+ item+revision 索引。
- `apps/server/src/store/store.ts`：`StopConfirmationRecord` + `confirmStop`（持久化服务端确认的 revision/mode/票集/token）、`getStopConfirmation`、`latestStopConfirmation`。
- `apps/server/src/assistant/stop-confirmation.test.ts`（新增）：6 测试。
- `work-item-schema.test.ts`：v27 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/stop-confirmation.test.ts | 0 | PASS（6 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1064 通过 / 4 跳过） |

## 验收判定
- 持久化确认绑定 revision/mode/票集/token。
- 确认后新增活跃票 → staleSet，且新预览携带新 token（不让过期确认顺手停新票）。
- 目标切 revision → missingConfirmVersion。
- 删改 ID → staleSet。
- 未变化重放 → 幂等（验证清单稳定）。
- 跨 actor → 确认按 actor 存储，他人确认不被冒用。
- 客户端不自报当前集合；确认走原安全校验（CSRF 路由在 P1-011）。

证据：p1-007.log、p1-007-fullserver.log

结论：P1-007 DONE。
