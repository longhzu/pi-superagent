# P0-063 结果（runId: p0-063）

## 改动
- `apps/web/src/assistant/use-assistant-home.ts`：`offline` 事件标记断线（保留最后成功结果与时间），`online` 恢复立即重同步并清除断线标记。
- `apps/web/src/assistant/AssistantHome.tsx`（既有）：可区分状态文字——首次加载"正在整理首页…"、真实空库由 FocusReport 空态、成功刷新 ready、断线"连接中断，显示最后结果（时间）"、409 过期"数据已过期，正在重新同步（最后成功时间）"、partial coverage 提示、错误 role="alert"。失败不显示 0 或"全部完成"；回填历史不标"刚刚发生"（P0-041 基线）。
- `apps/web/src/assistant/use-assistant-home.test.ts`：新增断线/恢复测试（offline 保留最后结果与时间、online 清除标记并重同步）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/web | 0 | PASS（46 通过） |
| typecheck --workspace @superagent/web | 0 | PASS |

浏览器证据（A01 空库、A08 断后端截图与 DOM）在 P0-069/P0-072 批次采集。

结论：P0-063 DONE（浏览器确认待 P0-069/072）。
