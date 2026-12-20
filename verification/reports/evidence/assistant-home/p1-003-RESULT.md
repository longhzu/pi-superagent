# P1-003 结果（runId: p1-003）

## 改动
- 迁移 **v26**（`apps/server/src/store/schema.ts`）：新增 `goal_drafts` 表（id/session_id/project_id/actor/original_request/question/status OPEN|ANSWERED|CANCELLED/created_at/updated_at）+ actor+project+status 索引。不改 v25 及以前。
- `apps/server/src/store/store.ts`：`GoalDraftRecord` 存储形状 + `createGoalDraft`（同 actor+project 复用未决草稿，不重复建动作）、`getOpenGoalDraft`、`resolveGoalDraft`（ANSWERED/CANCELLED 一次性）、`listGoalDrafts`。
- `apps/server/src/assistant/assistant-service.ts`：createPlan 歧义拦截时持久化可恢复草稿（原话+问题），重放复用同一未决草稿。
- 新增 `apps/server/src/store/goal-drafts.test.ts`（6 测试）；`work-item-schema.test.ts` 更新为 v26 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/store/goal-drafts.test.ts | 0 | PASS（6 通过） |
| npm.cmd run test --workspace @superagent/server -- src/assistant/assistant-service.test.ts | 0 | PASS（35 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1040 通过 / 4 跳过） |

## 验收判定
- 重启后恢复原话与同一问题：survives-a-restart 测试 PASS。
- 首页只显示一个"等你决定"：同 actor+project 复用未决草稿，OPEN 计数=1。
- 重放不新增：reuses-the-same-open-draft 测试 PASS。
- 放弃草稿保留审计：resolveGoalDraft CANCELLED 保留行，二次 resolve 不改状态。
- 草稿不计入目标/确认版本/进度：does-not-count 测试 PASS（work_items/revisions 不变）。

证据：p1-003.log、p1-003-schema.log、p1-003-fullserver.log

结论：P1-003 DONE。
