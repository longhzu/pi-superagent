# P1-005 结果（runId: p1-005）

## 改动
- `packages/contracts/src/stop.ts`（新增）：`STOP_MODES`（stopFurtherDispatch/stopIncludingInFlight，无"停止所有"模糊布尔）、`TICKET_STOP_RESULTS`（stopped/processing/failed/unknown）、`StopPreview`、`StopPreviewTicket`、`StopCommand`、`TicketStopReceipt`、`StopCommandRejection` DTO；从 index 导出。
- `apps/server/src/assistant/stop-validation.ts`（新增）：`validateStopCommand` 拒绝空集合/重复 ID/混合项目/未知模式/缺失确认版本/过期集合；返回拒绝清单不抛错。
- `apps/server/src/assistant/stop-validation.test.ts`（新增）：9 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/contracts | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/stop-validation.test.ts | 0 | PASS（9 通过） |
| npm.cmd run test --workspace @superagent/contracts | 0 | PASS（7 通过） |

## 验收判定
- 空集合/混合项目/重复 ID/未知模式/缺失确认版本 → 各自拒绝码。
- 过期集合（确认后变化）→ staleSet，要求重新确认。
- 未变化重放 → 幂等（拒绝清单稳定编码）。
- 停止命令不写成回滚/撤销外部副作用保证；每票结果允许 stopped/processing/failed/unknown。

证据：p1-005.log、p1-005-contracts.log

结论：P1-005 DONE。
