# P2-008 结果（runId: p2-008）

## 改动
- 迁移 **v32**（`apps/server/src/store/schema.ts`）：`annotation_imports` 表（id/note_id/version/ticket_id/item_id/project_id/actor/candidate/file/line_start/line_end/body/source/dedup_key UNIQUE/confirmed/created_at）+ note+candidate 索引。
- `apps/server/src/store/store.ts`：`importAnnotationDraft`（唯一 dedup key 幂等；重放不增行）、`listAnnotationImports`、`confirmAnnotationImport`（confirmed 不覆盖）。
- `apps/server/src/assistant/annotation-import.ts`（新增）：`importAnnotationDraft` 重新校验 actor/项目/ticket/会话/候选版本/仓库相对路径/note 版本；服务端绑定 actor/candidate，客户端自报不信托；ticket 不符/过期候选拒绝。
- `apps/server/src/assistant/annotation-import.test.ts`（新增）：7 测试。
- `work-item-schema.test.ts`：v32 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/annotation-import.test.ts | 0 | PASS（7 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1177 通过 / 4 跳过） |

## 验收判定
- 合法导入 → 一行；重复 note 重放 → 不增行（duplicate=true）。
- 同 ID 改正文 → 新版本（两版都保留，不覆盖）。
- ticket 不符 → ticket_mismatch；过期候选 → stale_candidate。
- 绝对路径/穿越/越界 → 拒绝，不落库。
- 确认幂等；confirmed 行不覆盖。
- 不跨 ticket/项目复用 noteId；导入不等同批准/返工。

证据：p2-008.log、p2-008-fullserver.log

结论：P2-008 DONE。
