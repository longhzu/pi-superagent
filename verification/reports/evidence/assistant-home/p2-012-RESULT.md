# P2-012 结果（runId: p2-012）

## 改动
- `apps/server/src/assistant/review-audit.ts`（新增）：`buildReviewAudit` 从 annotation_imports + work_item_events（feedback_submitted/rework_linked）构建单一可追溯审计时间线；按项目/项/actor 限定，按 key 分页；重复导入不重复事件（唯一 dedup key）；过期/失败动作保留 reason；不存凭据/整段源码/日志。
- `apps/server/src/assistant/review-audit.test.ts`（新增）：5 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/review-audit.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1198 通过 / 4 跳过） |

## 验收判定
- 从首页活动可追到原始 note（annotation_imported）、用户确认与 input（feedback_submitted）、返工（rework_linked）。
- 重复导入不重复事件（重放不增审计条目）。
- 过期/失败动作保留原因（rework reason=expired_candidate）。
- 跨项目不可见（other 项目 0 条）。
- 按 key 分页无重叠。
- 原始批注与用户编辑版不混淆（独立条目）；Arca 本地事件不直接进已完成状态。

证据：p2-012.log、p2-012-fullserver.log

结论：P2-012 DONE。
