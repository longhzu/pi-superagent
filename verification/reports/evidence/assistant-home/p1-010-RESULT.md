# P1-010 结果（runId: p1-010）

## 改动
- 迁移 **v28**（`apps/server/src/store/schema.ts`）：`ticket_stop_receipts` 表（seq/ticket_id/item_id/revision/confirmation_id/result/note/created_at）+ ticket/confirmation 索引；append-only。
- `apps/server/src/store/store.ts`：`recordStopReceipt`（追加，不覆盖历史）、`listStopReceipts`、`latestStopReceipt`、`retryableStopTickets`（仅 unknown/failed 且仍在途）。
- `apps/server/src/assistant/stop-inflight.ts`：executeStopInFlight 同时写回执表与统一事件；新增 `retryStopInFlight`（仅重试可重试票）。
- `apps/server/src/assistant/stop-receipts.test.ts`（新增）：5 测试。
- `work-item-schema.test.ts`：v28 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/stop-receipts.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1079 通过 / 4 跳过） |

## 验收判定
- 每确认票一条 append-only 回执；后续状态不覆盖历史（两条都保留，latest 取最新）。
- 仅 unknown/failed 且仍在途的票可重试；stopped/终态票不重试。
- 重放不变集合：stopped 票不重试、回执不新增。
- timeout 记 unknown 不记 stopped；终态票（DELIVERED）failed 回执也不重试。
- 未知项保留人工处理路径（unknown 回执 + note）。

证据：p1-010.log、p1-010-fullserver.log

结论：P1-010 DONE。
