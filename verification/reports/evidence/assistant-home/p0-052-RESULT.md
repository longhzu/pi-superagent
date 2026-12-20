# P0-052 结果（runId: p0-052）

## 改动
- `apps/web/src/api.ts`：新增只读客户端 `getAssistantHome`/`getAssistantWorkItems`/`getAssistantWorkItem`/`postAssistantReadCursor`，类型来自共享 DTO（WorkItemHomeResponse/WorkItemListPage/WorkItemDetailResponse）；`buildQuery` 用 encodeURIComponent 编码可选参数（与既有 brief URL 约定一致，空格为 %20）；不绕过现有 CSRF/Cookie 包装；`api()` 错误提取兼容 `{error:{code,message}}` 与旧字符串形状。
- `apps/web/src/api.test.ts`：新增 5 组（home 参数编码与省略、work-items 筛选/cursor/limit、详情 ID 转义、read-cursor CSRF 写、400/409 错误传播）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：URLSearchParams 把空格编成 +；改 encodeURIComponent 后修复 |
| 重跑 test（web） | 0 | PASS（11 通过） |
| typecheck --workspace @superagent/web | 0 | PASS |

客户端不计算状态/总数/日期；不新增 HTTP 库。

证据：p0-052.log

结论：P0-052 DONE。
