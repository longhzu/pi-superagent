# P2-003 结果（runId: p2-003）

## 改动
- 迁移 **v31**（`apps/server/src/store/schema.ts`）：`review_sessions` 表（id/item_id/ticket_id/project_id/actor/host_id/workspace_id/base_commit/final_head/final_tree/candidate_kind/description_version/status current|stale|closed/created_at）+ UNIQUE(ticket_id, final_head) + item 索引。不编辑 P0 v25。
- `apps/server/src/store/store.ts`：`ReviewSessionRecord` + `registerReviewSession`（同候选重放返回同一会话；新 finalHead 新建版本并使旧会话 stale）、`getReviewSession`、`listReviewSessions`（actor/project 过滤）。
- `apps/server/src/store/review-sessions.test.ts`（新增）：4 测试。
- `work-item-schema.test.ts`：v31 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/store/review-sessions.test.ts | 0 | PASS（4 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1143 通过 / 4 跳过） |

## 验收判定
- 同候选重放 → 同一会话（duplicate=true，同 id）。
- 换 finalHead/tree → 新建版本（descriptionVersion=2，status=current），旧会话可识别为 stale。
- 不保存管理员 Cookie/密钥；宿主路径非主键（id 为 RVS- 生成）。
- 跨项目/actor 列表过滤正确。
- Arca 不写 Pi Ticket 状态（仅会话映射）。

证据：p2-003.log、p2-003-fullserver.log

结论：P2-003 DONE。
