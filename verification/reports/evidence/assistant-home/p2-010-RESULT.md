# P2-010 结果（runId: p2-010）

## 改动
- 迁移 **v33**（`apps/server/src/store/schema.ts`）：`feedback_drafts` 表（id/item_id/project_id/actor/candidate/entries_json/created_at/updated_at）+ item 索引。
- `apps/server/src/store/store.ts`：`FeedbackDraftRecord`/`FeedbackDraftEntry` + `saveFeedbackDraft`（同 item+actor+candidate 原地更新）、`getFeedbackDraft`、`listFeedbackDrafts`。
- `apps/server/src/app.ts`：`POST /api/assistant/feedback-draft`（CSRF 保护，存草稿不自动发送）。
- `apps/web/src/api.ts`：`saveFeedbackDraft` + 类型。
- `apps/web/src/assistant/ReviewFeedbackPanel.tsx`（新增）：展示导入批注+陈旧原因、可编辑/剔除、只存草稿不自动发送、保留来源与版本。
- 测试：`feedback-drafts.test.ts` +4、`ReviewFeedbackPanel.test.tsx` +4、`work-item-schema.test.ts` v33。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server / web | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1188 通过 / 4 跳过） |
| npm.cmd run test --workspace @superagent/web | 0 | PASS（66 通过） |

## 验收判定
- 正常/过期/不可定位/部分导入：面板展示批注+来源+版本+陈旧原因；剔除/重纳入不自动发送。
- 编辑保留来源与版本（version+1，source 不变）。
- 确认前 Scheduler/inputs 写计数 0（saveFeedbackDraft 只存草稿）。
- 跨 actor/项目隔离；空态提示。
- 键盘/窄屏：checkbox/textarea/button 语义 + role=status。

证据：p2-010-server.log、p2-010-web.log、p2-010-fullserver.log

结论：P2-010 DONE。
