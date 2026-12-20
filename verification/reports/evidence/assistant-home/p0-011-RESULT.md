# P0-011 结果（runId: p0-011）

## 改动
- 新增 `apps/server/src/assistant/work-item-validation.ts`：Zod 严格校验列表查询（role/metric/period/state 枚举、limit 1–100 默认 20、custom 含首尾日期且不倒置、cursor/snapshot 非空）与已读游标请求体；`WorkItemQueryError` + `toWorkItemErrorResponse` 稳定映射 400/401/403/404/409/503；错误消息不泄漏路径/SQL/凭据；查询参数中的任意 actor 被剥离。
- 新增 `apps/server/src/assistant/work-item-validation.test.ts`：7 组矩阵。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/server -- src/assistant/work-item-validation.test.ts | 0 | PASS（7 通过） |

证据：p0-011.log

结论：P0-011 DONE。P0-001–011 基础与契约批次完成；下游 P0-012 起可领取。
