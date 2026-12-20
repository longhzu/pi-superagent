# P0-021 结果（runId: p0-021）

## 改动
- `apps/server/src/store/store.ts`：
  - `receiveEvent` 独立工单分支：登记 standalone 目标后同事务写 work_item_tickets 映射（role=standalone，无虚构步骤），使交付/撤验事实可达统一事件流。
  - 新增 `recordDeliveryFact`：按票映射写 `delivered`/`delivery_invalidated` 事件（sourceKind=delivery，payload 仅 ticketId/finalHead/finalTree 安全引用；稳定 sourceId 幂等）。
- `apps/server/src/delivery/delivery-service.ts`：
  - `complete()` 成功路径：DELIVERED 后记录 delivered 事实（sourceId 绑定 finalHead/finalTree）。
  - `complete()` 失败路径：记录 delivery_invalidated。
  - `auditDelivered()` 撤验：先读报告引用再失效，记录 delivery_invalidated（历史保留，重验只按新 sourceId 再计）。
- 新增 `apps/server/src/delivery/work-item-delivery.test.ts`：3 组（delivered 事实与安全引用+重放幂等、审计撤验记录一次且历史保留、未映射票不记）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（work-item-delivery + delivery-service） | 0 | PASS（14 通过，含既有 DeliveryService 审计断言） |
| typecheck --workspace @superagent/server | 0 | PASS |

边界确认：GET/轮询不重跑验收；DELIVERED 布尔不猜证据有效；模型/Arca 不写该事件；撤验保留历史。

证据：p0-021.log

结论：P0-021 DONE。
