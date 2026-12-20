# P1-011 结果（runId: p1-011）

## 改动
- `apps/server/src/app.ts`：新增 `GET /api/assistant/work-items/:id/stop-preview`（服务端预览）与 `POST /api/assistant/work-items/:id/stop`（确认+执行，CSRF 保护，绑定 revision/mode/票集，过期集合拒绝）。
- `apps/web/src/api.ts`：`getStopPreview`、`confirmStop` + `StopExecutionResult`/`StopTicketOutcome` 类型。
- `apps/web/src/assistant/StopPanel.tsx`（新增）：展示服务端预览、显式选择范围后才启用确认、逐票结果文字（非颜色）、"全部已停止"仅在服务端证明后显示、过期集合自动重确认。
- `apps/web/src/assistant/EvidenceDrawer.tsx`：详情内嵌 StopPanel。
- `apps/web/src/styles.css`：stop-panel 样式（含窄屏）。
- 测试：`assistant-home-api.test.ts` +5（预览/404/确认/400/CSRF）；`StopPanel.test.tsx` +5；`api.test.ts` +2；`AssistantHome.test.ts` mock 更新。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server / web | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1084 通过 / 4 跳过） |
| npm.cmd run test --workspace @superagent/web | 0 | PASS（59 通过） |
| npm.cmd run build --workspace @superagent/web | 0 | 通过 |

## 验收判定
- 预览 ID 来自服务端，非当前焦点/标题；在途票不默认勾选。
- 确认内容与提交集合逐项一致（票集+token 绑定）。
- 部分失败逐票展示 stopped/processing/failed/unknown；timeout 不写 stopped。
- 集合变化 → stale_confirmation → 自动重载预览并要求重确认。
- CSRF/断网：无 CSRF 403；加载失败 role=alert。
- 键盘/窄屏：radio/button 语义 + stop-panel 样式；读屏 role=group/status。

证据：p1-011-api.log、p1-011.log、p1-011-fullserver.log

结论：P1-011 DONE。
