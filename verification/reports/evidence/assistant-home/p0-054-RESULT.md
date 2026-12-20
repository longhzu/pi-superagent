# P0-054 结果（runId: p0-054）

## 改动
- 新增 `apps/web/src/assistant/use-assistant-home.ts`：`useAssistantHome` hook——请求代次（generation）+ AbortController 隔离跨 scope 迟到响应；scope 切换立即清可见数据并重拉；同 scope 续读把上次焦点作为 focusId；卸载后不 setState；首页 ready 后拉第一页清单。不用 setTimeout 赌顺序；不改轮询策略（P0-062）。
- 新增 `apps/web/src/assistant/use-assistant-home.test.ts`（jsdom + react act）：5 组——当前 scope 加载、A 迟到响应不进 B 视图（B 全程无 A 标题）、切换立即清空、B 失败显示错误、卸载后不 setState。
- `apps/web/vite.config.ts`：resolve.dedupe react/react-dom；test.server.deps.inline。
- `apps/web/package.json`：devDependency jsdom（hook 测试环境）。

## 调试记录（失败→修复→重跑）
1. `root.render(Harness())` 直接调用函数 → 改为传组件引用；
2. 直接函数引用 `root.render(Harness)` 在此环境静默不渲染 → 改 `createElement(Harness)`（探针 5 确认）；
3. mock 默认值在 afterEach 设置导致首个测试 undefined → 改 beforeEach；
4. IS_REACT_ACT_ENVIRONMENT 缺失 → 测试内设置。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/web | 0 | PASS（26 通过） |
| typecheck --workspace @superagent/web | 0 | PASS |

证据：p0-054.log

结论：P0-054 DONE。
