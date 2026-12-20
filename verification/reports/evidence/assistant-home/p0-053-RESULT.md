# P0-053 结果（runId: p0-053）

## 改动
- 新增 `apps/web/src/assistant/state.ts`：纯 reducer `assistantHomeReducer` + `AssistantHomeState`/事件类型。规则：跨 scope 迟到响应丢弃不合并；409 stale 清不兼容清单但保留最后成功 home；offline 保留最后结果与时间；轮询不改选中焦点；seenSeq 只升不降（仅 seenUpdated 提升）；scopeChanged 立即清空前一 scope 可见数据。不重算进度/统计，草稿不进 URL/日志。
- 新增 `apps/web/src/assistant/state.test.ts`：10 组表驱动转换测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：list 跨 scope 丢弃逻辑与事件类型不匹配；修正 reducer（按 home.scopeKey 判定）与测试夹具后重跑 |
| 重跑 test（web） | 0 | PASS（21 通过，含 P0-052 的 11 项） |
| typecheck --workspace @superagent/web | 0 | PASS |

证据：p0-053.log

结论：P0-053 DONE。
