# P0-033 结果（runId: p0-033）

## 改动
- 新增 `apps/server/src/assistant/work-item-scope.ts`：`resolveWorkItemScope`（actor 仅来自已认证会话；registeredProjectIds 来自服务端配置；项目会话必须匹配 projectId；未知/他人会话 404 不区分无权；未注册项目 404；功能停用 403；缺 actor 401）与 `assertItemVisible`（范围外 item 与不存在同为 false，不泄漏存在性）。`WorkItemScopeError` 携带稳定状态码。
- 新增 `apps/server/src/assistant/work-item-scope.test.ts`：8 组权限矩阵（全局/项目会话、未知会话、他人会话、项目不匹配、未注册项目、缺 actor、功能停用、可见性不泄漏、query 无 actor 覆盖）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（scope） | 0 | PASS（8 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-033.log

结论：P0-033 DONE。
