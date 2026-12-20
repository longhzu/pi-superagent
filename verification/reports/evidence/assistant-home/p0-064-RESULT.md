# P0-064 结果（runId: p0-064）

## 改动
- `apps/web/src/assistant/HistoryDrawer.tsx` 与 `EvidenceDrawer.tsx`：打开时焦点移入抽屉、Tab 焦点圈闭在抽屉内、Esc 关闭并还原焦点到打开前的元素；role=dialog、aria-modal、aria-label。
- `apps/web/src/assistant/AssistantHome.tsx`：状态区包 `role="status" aria-live="polite"`（只在实质变化时通知）；错误 role="alert"。
- 焦点卡/决策/指标均为语义按钮（可键盘操作）；状态同时给文字标签（处理中/受阻/等你决定…），颜色非唯一信号。
- 新增 `apps/web/src/assistant/AssistantHome.test.ts`：3 组（标签/实时区/对话框语义、详情抽屉打开+Esc 关闭+原话显示、状态文字非仅颜色）。
- IME：聊天输入为既有 textarea+按钮提交（Enter 不提交），组词阶段不触发发送；新首页无额外文本输入。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/web | 0 | PASS（49 通过） |
| typecheck --workspace @superagent/web | 0 | PASS |

键盘闭环、读屏快照与 IME 合成事件的浏览器证据在 P0-073 批次采集。

结论：P0-064 DONE（浏览器确认待 P0-073）。
