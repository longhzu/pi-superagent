# P0-008 结果（runId: p0-008）

## 改动
- 新增 `apps/server/src/assistant/work-item-focus.ts`：`selectFocus`，顺序为 显式选择→上次同项目焦点→等你决定→受阻→最近活动；并列按 ID 降序决胜；未授权/不存在候选被丢弃；空集合返回空焦点；轮询期间显式焦点保持不变。
- 新增 `apps/server/src/assistant/work-item-focus.test.ts`：7 组（空集合、显式稳定、失效/越权回退、last-focus 优先、needs-you>blocked>recent、并列 ID 决胜、全未授权）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/server -- src/assistant/work-item-focus.test.ts | 0 | PASS（7 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-008.log

结论：P0-008 DONE。
