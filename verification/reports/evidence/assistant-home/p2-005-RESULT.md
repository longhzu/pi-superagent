# P2-005 结果（runId: p2-005）

## 改动
- `apps/server/src/assistant/review-diff.ts`（新增）：`committedReviewDiff`（baseCommit..finalHead 完整 tree diff，-M 检测重命名，与 git diff-tree 独立结果一致）；`uncommittedReviewDiff`（base tree + workspaceFingerprint + 完整工作区文件清单，staged+unstaged+untracked 一起，不只未暂存）；`workspaceFingerprint`（内容指纹，非路径）。二进制文件标 binary 且无假行号。
- `apps/server/src/assistant/review-diff.test.ts`（新增）：6 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/review-diff.test.ts | 0 | PASS（6 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1155 通过 / 4 跳过） |

## 验收判定
- 干净已提交候选：完整 tree diff 与 git diff-tree 独立结果一致；干净树无漂移。
- 二进制文件 → binary=true，lineStart=null（无假行号）。
- 未提交候选：绑定 baseTree + workspaceFingerprint；staged+unstaged 都覆盖。
- 重命名 → 单一 renamed 记录（非删除+新增）。
- 工作区指纹：同树稳定，内容变化则变（非路径相等）。
- 不把分支移动当候选变化（commit/tree 事实）。

证据：p2-005.log、p2-005-fullserver.log

结论：P2-005 DONE。
