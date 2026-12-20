# P0-065 结果（runId: p0-065）

## 改动
- `apps/web/src/styles.css`：新增新版首页组件样式（焦点卡、决定列表、指标按钮、抽屉、历史清单），全部 `overflow-wrap: anywhere` 防长标题/URL/证据名溢出；768px 以下指标两列、抽屉全宽、按钮换行；480px 以下指标单列、决定/历史项纵向排列。桌面基线规则不变。
- 修复：误删的 `.assistant-plan` 规则已恢复。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/web | 0 | PASS（49 通过） |
| npm.cmd run build --workspace @superagent/web | 0 | PASS（tsc + vite build） |

360px/768px 实际 scrollWidth 断言与桌面/窄屏截图在 P0-073 批次采集。

结论：P0-065 DONE（浏览器确认待 P0-073）。
