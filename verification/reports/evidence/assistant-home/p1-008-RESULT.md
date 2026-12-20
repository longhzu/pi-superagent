# P1-008 结果（runId: p1-008）

## 改动
- `apps/server/src/assistant/stop-execution.ts`（新增）：`executeStopFurtherDispatch(store, confirmation, actor)`——确认仍有效时原子取消未派发步骤（复用 cancelAssistantPlan），保持在途 Ticket 原生命周期；无不飞时才标整体取消；记录 stop_further_dispatch 事实（唯一 source id）。
- `apps/server/src/assistant/stop-execution.test.ts`（新增）：5 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/stop-execution.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1069 通过 / 4 跳过） |

## 验收判定
- 有 in-flight 时：stillRunning=1、fullyCancelled=false、未派发步骤取消（2 步），在途票保持 RUNNING（不删票/不伪造全停）。
- 无 in-flight：fullyCancelled=true。
- 重放：唯一 source id → 事件不重复（零额外动作）。
- 过期确认（新增活跃票改变 token）→ stale_confirmation 拒绝。
- 跨 actor → confirmation_actor_mismatch。
- 不删除历史/工单，不跳过审计（事件入账），不改用新取消旁路（复用 cancelAssistantPlan）。

证据：p1-008.log、p1-008-fullserver.log

结论：P1-008 DONE。
