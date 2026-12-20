# P0-020 结果（runId: p0-020）

## 改动
- `apps/server/src/store/store.ts`：
  - 新增 `recordParticipation`：仅当票已映射目标时以真实 actor 写 `participated` 事件（sourceKind=decision，稳定 sourceId 幂等）；未映射票不记。
  - `decidePendingAction`：决策成功落库的同事务记录参与（含 decision/remember/actionId payload）；被拒/重放不写。
- `apps/server/src/app.ts`：
  - `/api/tasks/:id/clarify`：回答落库后记录会话 actor 参与（sourceId `clarify:<ticket>:<followUp>`）。
  - `/api/tasks/:id/approve`：批准成功后记录 confirmedBy actor 参与（sourceId `approve:<ticket>:<mandate>`）。
- 新增 `apps/server/src/store/work-item-participation.test.ts`（5 组：真实 actor 记录、重放不重复、拒绝记录、未映射不记、sourceId 幂等）；`apps/server/src/app.test.ts` 新增 P0-020 用例（批准路由记录参与者、错误状态拒绝不增）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：夹具 assignments.mandate_id NOT NULL/FK；补 mandates+assignments 行后修复 |
| 重跑 participation + app.test.ts | 0 | PASS（42 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

边界确认：普通"好"句子、后台模型、轮询、已读游标均不调用 recordParticipation；计划 owner 不自动成为 approver（approve 用 mandate.confirmedBy）。

证据：p0-020.log

结论：P0-020 DONE。
