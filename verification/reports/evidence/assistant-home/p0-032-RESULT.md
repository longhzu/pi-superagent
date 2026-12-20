# P0-032 结果（runId: p0-032）

## 改动
- `apps/server/src/assistant/work-item-projector.ts`（进度部分）：`computeWorkItemProgress` 生成 done/total（无步骤=null）、phase、lastFact/factAt（统一事件流最后事实）、currentAction（验证步骤领先，文字来自已知状态）、nextAction/nextActor、evidenceRefs；步骤标题取自持久化 assistant_plan_steps（缺省用 stepId，不编造）；整体验收缺口以 facts 为准（有 overall_acceptance_passed 即关闭）。
- 测试 11 组覆盖：运行中 CURRENT、验证+并行、失败受阻、步骤全过缺整体验收、有整体验收 ACCEPTED、取消在途、无步骤 null、等待条件不算待办、证据引用无绝对路径、未知状态从严、未知 item null。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：awaitingOverallAcceptance 误用 progress 的 allDone（无视整体验收记录）；改为以 facts 判定后修复 |
| 重跑 projector + typecheck | 0 | PASS（11 通过） |

与 P0-031 状态组合无矛盾（同一 facts 输入）；证据引用均可被原认证下载端点解析（event 引用形式）。

证据：p0-031-032.log

结论：P0-032 DONE。
