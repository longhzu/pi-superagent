# P0-007 结果（runId: p0-007）

## 改动
- 新增 `apps/server/src/assistant/work-item-progress.ts`：`computeWorkItemProgress`，只按当前确认版本必要步骤算 done/total；最新有效尝试 DELIVERED 且证据有效才计完成；失败/跳过/取消/撤验不计；无步骤 done/total=null；验证步骤优先作为 currentAction，并行步骤单列；全部步骤完成但缺整体验收时 awaitingOverallAcceptance=true 且不报"下一步"。
- 新增 `apps/server/src/assistant/work-item-progress.test.ts`：7 组（四步计划、并发验证、失败/撤验不计、旧失败尝试不覆盖、非必要步骤、无步骤、整体验收缺口）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首次测试 | 1 | FAIL：并行时 currentAction 取了 RUNNING 而非 VERIFYING；修正实现（验证步骤领先）后重跑 |
| 重跑 test | 0 | PASS（7 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-007.log

结论：P0-007 DONE。与 P0-006 共用归一化事实形状（latestTicketState/deliveredWithValidEvidence），状态与进度不矛盾。
