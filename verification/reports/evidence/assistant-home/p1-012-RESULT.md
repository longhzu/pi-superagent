# P1-012 结果（runId: p1-012）

## 改动
- `packages/contracts/src/overall-acceptance.ts`（新增）：`OVERALL_ACCEPTANCE_KINDS`（step/combined/test/review/evidence）、`OverallAcceptanceCandidate`、`OverallAcceptanceSpec`、`OverallAcceptanceResult` DTO；从 index 导出。
- `apps/server/src/assistant/overall-acceptance.ts`（新增）：`buildOverallAcceptanceSpec`（从 revision 的步骤票+复核+证据列全候选集合，无法列全→complete=false）、`evaluateOverallAcceptance`（逐候选按权威验收事实判定，单票 DELIVERED≠组合通过，模型不自报 PASS，旧版 COMPLETED 不覆盖新失效证据）。
- `apps/server/src/assistant/overall-acceptance.test.ts`（新增）：6 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/contracts / server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/overall-acceptance.test.ts | 0 | PASS（6 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1090 通过 / 4 跳过） |

## 验收判定
- 单票 DELIVERED 无复核/证据 → 未通过（missingRequired>0）。
- 步骤全过+有效证据+复核 → 通过。
- 缺任一必要产物（如无复核）→ 明确未通过原因（review: 被点名）。
- 证据失效 → 即使票 DELIVERED 也不通过。
- 无 revision → complete=false，不生成可执行验收（"无法列全"）。
- 候选集合枚举 step/review/evidence 且均 required。

证据：p1-012.log、p1-012-fullserver.log

结论：P1-012 DONE。
