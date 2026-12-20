# P2-016 结果（runId: p2-016）

## 改动
- `apps/server/src/assistant/offline-sync.ts`（新增）：`syncAnnotations`（离线保留全部未同步草稿，不假装导入；在线同步；重复同步按 noteId 幂等；失败票保持未同步）、`cleanupTemporaryCopy`（无法证明完成时报告临时目录，不扩大删除范围）、`buildSyncStatus`（明确同步状态，证据页保持可达）。
- `apps/server/src/assistant/offline-sync.test.ts`（新增）：8 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/offline-sync.test.ts | 0 | PASS（8 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1231 通过 / 4 跳过） |

## 验收判定
- 断 Pi/断 Arca/离线 → 草稿保留未同步（不假装导入）。
- 超时/响应丢失 → 失败票保持未同步，state=failed。
- 重复重连/重复同步 → noteId 幂等（不重复副作用）。
- 清理失败 → 报告临时目录，不静默扩大删除范围。
- 草稿不上传遥测（unsyncedNoteIds 仅本地状态）。
- 界面明确同步状态（offline/pending_sync/synced）；主任务/审批继续在 Pi 可用。

证据：p2-016.log、p2-016-fullserver.log

结论：P2-016 DONE。
