# P0-061 结果（runId: p0-061）

## 改动
- 新增 `apps/web/src/assistant/local-state.ts`：`localStateKey`（actor+project+session，不含秘密）、`createLocalStateStore`（window.localStorage 包装；不可用/抛错时降级内存 map 并标 degraded；损坏 JSON 视为空不抛）、`restoreLocalState`/`persistLocalState`。
- 新增 `apps/web/src/assistant/local-state.test.ts`：7 组（键隔离、往返、存储抛错降级、无存储降级、损坏存储、clear、重开恢复/清除不残留）。
- `apps/web/src/assistant/use-assistant-home.ts`：scope 切换恢复本地焦点与阅读位置（轮询不改焦点）；markSeen 成功后持久化阅读位置。
- `apps/web/src/App.tsx`：AssistantPage 接收 actor；会话切换恢复未发送草稿；updateDraft 持久化草稿（仅本地，不进 API/日志/遥测）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| typecheck --workspace @superagent/web | 0 | PASS |
| npm.cmd run test --workspace @superagent/web | 0 | PASS（42 通过） |

边界确认：草稿不进 API/日志/遥测；本地阅读位置不等于服务端已读（服务端游标只经 read-cursor 端点提升）；不跨账号恢复（键含 actor）。

浏览器证据（刷新恢复、退出清除、存储不可用提示）在 P0-073 批次采集。

结论：P0-061 DONE（浏览器确认待 P0-073）。
