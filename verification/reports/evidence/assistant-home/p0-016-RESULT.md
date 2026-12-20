# P0-016 结果（runId: p0-016）

## 改动
- `apps/server/src/store/store.ts`：`receiveEvent` 无计划上下文时同事务登记独立目标（origin_kind=source_event、origin_key=事件 ID、owner=服务端确认 actor、originalRequest=原话、acceptance 空、不虚构步骤）。外部事件经 routeSourceEvent 不走此路径，不可信 actor 不能成为 owner。
- `apps/server/src/app.ts`：`/api/tasks` 增加可选 `idempotencyKey`（共享 submitSchema）；键→确定性事件 ID（actor+project+key 哈希）；提交前校验同键异内容/异身份→409；重试复用首个 Ticket；旧响应形状不变。
- 新增 `apps/server/src/store/work-item-direct.test.ts`（4 组）与 `apps/server/src/app.test.ts` 新增 P0-016 用例（幂等重试、冲突 409、单目标、原话、旧形状）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（work-item-direct + binding + plan + items-store + app.test.ts） | 0 | PASS（58 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-016.log

结论：P0-016 DONE。
