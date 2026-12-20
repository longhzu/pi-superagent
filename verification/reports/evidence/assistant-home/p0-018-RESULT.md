# P0-018 结果（runId: p0-018）

## 改动
- `apps/server/src/store/store.ts`：
  - `createAssistantPlan`：登记目标后同事务写 `plan_created` 统一事件（actor=真实创建者，sourceId `plan:<id>:created`）。
  - 新增私有 `workItemForPlan`（plan→最新 revision，legacy 无则 null）。
  - `updateAssistantPlanStep`：状态变化同事务写 `step_status_changed`（actor=system，sourceId 含 from->to，重复转换幂等；SUCCEEDED 不等同整体验收）。
  - `setAssistantPlanStatus`：状态变化写 `plan_finished`（system）。
  - `cancelAssistantPlan`：写 `plan_cancelled`（真实 actor，payload 含 skippedSteps；不声称在途票已停）。
  - `bindPlanStepTicket` 的 ticket_bound 事件改走 `appendWorkItemEvent` 原语。
- 新增 `apps/server/src/store/work-item-plan-events.test.ts`：7 组（创建事件与 actor、重放不重复、步骤转换幂等与稳定 sourceId、完成/失败、取消只记停止后续、legacy 无事件、seq 单调）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：2 个测试期望过时（重放事件计数含 plan_created；legacy 用例取 item 时机）；修正测试期望 |
| 重跑（plan-events + binding + plan + orchestrator + src/assistant） | 0 | PASS（107 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-018.log

结论：P0-018 DONE。
