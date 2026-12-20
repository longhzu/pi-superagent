# P0-062 结果（runId: p0-062）

## 改动
- `apps/web/src/assistant/use-assistant-home.ts`：P0-062 轮询——前台默认 2s（`pollMs` 可配），页面隐藏降频到 15s（`backgroundPollMs`），`visibilitychange` 恢复可见立即同步，`online` 事件立即重连同步；单一 timer，卸载清除；轮询只读（不写游标、不调模型、不审批、不派工）；慢请求经代次检查不重叠、不重复。
- `apps/web/src/assistant/use-assistant-home.test.ts`：新增 3 组 fake-timer 测试（前台节奏+卸载停止、隐藏降频+恢复立即同步、online 立即重连）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 typecheck | 1 | FAIL：timer 类型在 node+DOM 混合 lib 下冲突；改用全局 setInterval/ReturnType 后修复 |
| typecheck --workspace @superagent/web | 0 | PASS |
| npm.cmd run test --workspace @superagent/web | 0 | PASS（45 通过） |

证据：p0-062.log

结论：P0-062 DONE。
