# P2-002 结果（runId: p2-002）

## 改动
- `packages/contracts/src/review.ts`（新增）：`REVIEW_CANDIDATE_KINDS`（committed/uncommitted）、`ReviewFileRef`、`ReviewDescription`（projectId/itemId/ticketId/hostId/workspaceId/baseCommit/finalHead/finalTree/candidateKind + 未提交绑定 baseTree/workspaceFingerprint/files）、`ReviewRejection` DTO；从 index 导出。
- `apps/server/src/assistant/review-description.ts`（新增）：`validateReviewDescription`（拒绝绝对路径/路径穿越/shell 参数/凭据/分支名当 commit/缺 tree/跨项目/过期版本）、`sameReviewObject`。
- `apps/server/src/assistant/review-description.test.ts`（新增）：10 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/contracts | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/review-description.test.ts | 0 | PASS（10 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1139 通过 / 4 跳过） |

## 验收判定
- 干净提交候选 → 接受；未提交候选（无 finalTree，绑定 baseTree/指纹）→ 接受。
- 缺 tree（committed）→ missingTree；分支名当 commit → branchNameAsCommit。
- 绝对路径（C:\ 与 /）→ absolutePath；.. 穿越 → pathTraversal；shell 元字符 → shellArgument；凭据形状 → credential。
- 跨项目 → crossProject；过期版本 → staleVersion。
- 字段足以重建同一审阅对象（sameReviewObject；finalHead 变化 → 不同对象）。

证据：p2-002.log、p2-002-fullserver.log

结论：P2-002 DONE。
