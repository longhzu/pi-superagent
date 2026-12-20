# P0-055 结果（runId: p0-055）

## 改动
- 新增 `apps/web/src/assistant/AssistantHome.tsx`：新版首页组件——焦点卡（标题/阶段/进度/正在做/下一步/最后事实/阻碍/note）、期间统计行、等你决定列表、partial coverage 提示、空态、断线/过期状态行（带最后成功时间）、清单与手动刷新。全部文字来自服务端 DTO，不自行计算。
- `apps/web/src/App.tsx`：`AssistantPage` 增加 `assistantHomeV2` prop（来自 `/api/overview` 的 `assistantHomeV2`，服务端已计算 config&&总开关）；V2 开时在「助理汇报」位置原地挂载 `AssistantHome`，旧汇报/指标/统计区块整体让位；会话列表、输入框、建单/计划、审批入口保持原位；V2 开时旧统计/计划 10s 轮询停用，首屏只有一套轮询（新首页自身）。
- `packages/contracts/src/work-items.ts`：WorkItemSummary 增加可选 `note`（取消在途等诚实说明）。
- `apps/server/src/assistant/work-item-query.ts`：列表/焦点/详情映射补 `note`。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck（全部 workspace） | 0 | PASS |
| npm.cmd run test --workspace @superagent/web | 0 | PASS（26 通过） |
| npm.cmd run test --workspace @superagent/contracts | 0 | PASS（7 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1025 通过 / 4 跳过） |

## 浏览器证据
flag 0/1 的 DOM/网络截图在 P0-069–074 真实浏览器批次统一采集（任务书要求 UI 完成由该批次确认）；本任务的结构与开关逻辑已由上述测试覆盖。

结论：P0-055 DONE（浏览器确认待 P0-069–074）。
