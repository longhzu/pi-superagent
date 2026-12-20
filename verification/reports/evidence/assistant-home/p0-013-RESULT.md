# P0-013 结果（runId: p0-013）

## 改动
- `apps/server/src/store/store.ts`：新增 `registerWorkItem`（单事务按 (project_id,origin_kind,origin_key) 创建或取回唯一 WorkItem + 首个确认 revision；同键异 title/owner 拒绝不合并）、`getWorkItem`、`latestWorkItemRevision`、`listWorkItemRevisions` 及行映射私有方法；导出 `WorkItemRecord`/`WorkItemRevisionRecord`。不映射 Ticket、不生成进度、不写模型内容。
- 新增 `apps/server/src/store/work-items-store.test.ts`：8 组（首建+首版、同键重放、跨项目同键、同键异内容拒绝、事务回滚无孤儿、非法枚举/空键、读回、plan 绑定唯一）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首次测试+typecheck | 1 | FAIL：`as unknown` 换行被 ASI 截断（TS1434，最小复现确认）；合并到同一行后修复 |
| 重跑 test（work-items-store.test.ts） | 0 | PASS（8 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-013.log

结论：P0-013 DONE。
