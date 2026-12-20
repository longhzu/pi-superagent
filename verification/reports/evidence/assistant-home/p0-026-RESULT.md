# P0-026 结果（runId: p0-026）

## 改动
- `apps/server/src/assistant/work-item-backfill.ts`：新增 `readBackfillCoverage(store)`——只读扫描：无 owner 目标（missing_reference）、步骤票声明与映射冲突（multi_ticket_item）、步骤票缺映射（missing_reference）、历史摘要与未映射旧票使 coverage=partial；返回内部原因（含 ID，供审计）与安全对外摘要（不泄漏其他项目标题）；可见项目计数；不合并、不删除、不改写被隔离行。
- 新增 `apps/server/src/assistant/work-item-coverage.test.ts`：6 组（完整覆盖、无主隔离不丢弃、一票多主张隔离、未映射旧票保持 partial 且回填后 complete、历史摘要 partial、隔离摘要不泄漏标题）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：原"一票多目标"用重复 ticket 行构造，但 work_item_tickets.ticket_id 为 PK；改为"步骤声明与映射冲突"判定后修复 |
| 重跑 test | 0 | PASS（6 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-026.log

结论：P0-026 DONE。
