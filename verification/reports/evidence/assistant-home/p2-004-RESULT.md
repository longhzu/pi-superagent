# P2-004 结果（runId: p2-004）

## 改动
- `apps/server/src/assistant/review-copy.ts`（新增）：`createReviewCopy` 从冻结 finalHead/finalTree 证据在隔离目录物化只读审阅副本；核对 commit/tree 完全一致 + 文件哈希清单；拒绝 source_not_found/path_overlap/commit_mismatch/tree_mismatch/symlink_escape；`cleanupReviewCopy` 只触达本次显式临时根。
- `apps/server/src/assistant/review-copy.test.ts`（新增）：6 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/review-copy.test.ts | 0 | PASS（6 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1149 通过 / 4 跳过） |

## 验收判定
- 生成副本 commit/tree 与冻结证据一致 + 文件哈希（fileDigest 64 hex）。
- tree 不匹配 → tree_mismatch；commit 不存在/不匹配 → commit_mismatch。
- 路径重叠（副本在 Pi 工作区内）→ path_overlap。
- 源缺失 → source_not_found。
- 清理只触达显式临时根；源仓库 HEAD 不变。
- 不复制活动凭据/.env；不修改 Pi 冻结证据或原工作区。

证据：p2-004.log、p2-004-fullserver.log

结论：P2-004 DONE。
