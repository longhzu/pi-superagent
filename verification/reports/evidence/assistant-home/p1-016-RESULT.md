# P1-016 结果（runId: p1-016）

## 改动
- `apps/server/src/assistant/overall-acceptance-invalidation.test.ts`（新增）：4 测试，覆盖失效传播、阻塞、重验。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/overall-acceptance-invalidation.test.ts | 0 | PASS（4 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1107 通过 / 4 跳过） |

## 验收判定
- 证据失效 → 派生 ACCEPTED 被阻塞（非 ACCEPTED + blockers 可见），记录 overall_acceptance_failed 事实（不静默保留旧通过）。
- 恢复后重验 → 再次通过（ACCEPTED），原证据历史保留（不删除）。
- 重验不是新目标：item/revision 不变（不新建目标）。
- 失效不阻塞无关项目：demo 阻塞时 other 仍 ACCEPTED。

证据：p1-016.log、p1-016-fullserver.log

结论：P1-016 DONE。
