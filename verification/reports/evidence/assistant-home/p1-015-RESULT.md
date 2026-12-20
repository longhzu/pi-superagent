# P1-015 结果（runId: p1-015）

## 改动
- `apps/server/src/assistant/overall-acceptance-accepted.test.ts`（新增）：5 测试，证明 ACCEPTED 仅由整体验收权威事实派生。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/overall-acceptance-accepted.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1103 通过 / 4 跳过） |

## 验收判定
- 整体验收通过 → 唯一 ACCEPTED 状态（projector 由 overall_acceptance_passed 事实派生）。
- 裸 DELIVERED（无证据/复核）→ 非 ACCEPTED。
- 步骤项全交付但缺整体验收 → 非 ACCEPTED；整体验收通过后 → ACCEPTED。
- 通过后证据失效 → 不再 ACCEPTED（需重验）。
- 重放 → 唯一 source id，事件不重复，状态稳定。
- 不由 plan COMPLETED 或单票 DELIVERED 派生 ACCEPTED；不改原 Ticket 生命周期。

证据：p1-015.log、p1-015-fullserver.log

结论：P1-015 DONE。
