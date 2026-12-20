# P0-006 结果（runId: p0-006）

## 改动
- 新增 `apps/server/src/assistant/work-item-status.ts`：`resolveWorkItemStatus`，输入后端归一化事实（工单状态、待决数、整体验收缺口、证据撤回、取消在途、验收完成），按 ACCEPTED→CANCELLED→NEEDS_YOU→BLOCKED→ACTIVE→QUEUED 取唯一状态；另给 runningCount、pendingDecisionCount、阻碍明细与 note（"仍有 N 项在执行"）。未知枚举从严 BLOCKED/待核实；DELIVERED 无整体验收不算完成。
- 新增 `apps/server/src/assistant/work-item-status.test.ts`：穷举全部 20 个 TicketState、优先级组合、替代修复、未知状态、空集合共 6 组。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首次测试 | 1 | FAIL：phase 判定在"失败已被替代修复"时误判受阻；修正实现后重跑 |
| 重跑 test（work-item-status.test.ts） | 0 | PASS（6 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-006.log

结论：P0-006 DONE。
