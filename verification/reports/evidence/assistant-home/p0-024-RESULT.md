# P0-024 结果（runId: p0-024）

## 改动
- `apps/server/src/assistant/work-item-backfill.ts`：`backfillWorkItems` 增加历史步骤 Ticket 安全补挂：
  - 只根据服务端 `assistant_plan_steps.ticket_id` 列与可验证 local_panel 来源事件补挂；标题/相邻时间/assistant_messages.ticket_id 不参与归属。
  - 崩溃恢复：submit 后、回写前崩溃（step.ticket_id 为空）时，用固定事件 ID 的 metadata（planId/stepId）证明关联并补挂，同时修复服务端列（他人持有该票时不抢，避免 partial unique 冲突）。
  - 冲突：票已映射到其他目标时隔离计数，不猜。
  - 重复绑定与完整重跑零新增。
- 新增 `apps/server/src/assistant/work-item-backfill-mapping.test.ts`（4 组：列补挂、崩溃恢复、冲突隔离、幂等）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：冲突场景下修复列触发 partial unique；改为"他人持有不抢"后修复 |
| 重跑（mapping + backfill） | 0 | PASS（13 通过，含 P0-023 全部） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-024-025.log

结论：P0-024 DONE。
