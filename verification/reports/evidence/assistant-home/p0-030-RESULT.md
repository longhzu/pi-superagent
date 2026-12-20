# P0-030 结果（runId: p0-030）

## 改动
- 新增 `apps/server/src/assistant/work-item-acceptance.ts`：
  - `readTicketAcceptance(store, ticketId)`：归一化权威事实为 valid/invalidated/unverified。valid 需 DELIVERED + 有效 review report + 匹配的有效证据 + 无更新撤验；日期取自存储事件（非 tasks.updated_at）；最新权威事实按 seq 决定；安全引用 finalHead/finalTree；未映射/缺证明从严 unverified。
  - `readOverallAcceptanceGap`：必要票全部 valid 且无 overall_acceptance_passed 事件时返回"待整体验收"。
- 新增 `apps/server/src/assistant/work-item-acceptance.test.ts`：8 组（有效交付+存储日期、撤验留史、重验按新事实、无证据 unverified、报告证据错配、日期不猜 updated_at、整体验收缺口、未知票）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：pop() 变异数组致 delivered 事件丢失；改为索引读取后修复 |
| 重跑 test | 0 | PASS（8 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

不重跑命令/哈希/复核模型；无第二套评分器。

证据：p0-030.log

结论：P0-030 DONE。
