# P0-019 结果（runId: p0-019）

## 改动
- `apps/server/src/store/store.ts`：`updateTask` 集中桥接——当 patch.state 与票当前状态不同且该票已映射到目标（work_item_tickets）时，同（嵌套）事务写 `ticket_state_changed` 事件（actor=system，sourceId `task:<id>:<from>-><to>`，payload 含 from/to）。等待条件照实记录，不虚构用户待办；task_events.seq 与 plan event seq 只作来源 ID。
- 新增 `apps/server/src/store/work-item-ticket-events.test.ts`：6 组（13 种状态转换逐一验证、等待条件为 system 事实、无操作不写、重复转换幂等不重复、未映射票无事件、事务同回滚）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑（ticket-events + plan-events + binding + delivery-service） | 0 | PASS（30 通过） |
| 全量 server 测试首跑 | 1 | FAIL：deployment-drivers 1 例 DPAPI "Access denied"（环境性，非本任务代码；pwsh/cmd 双进程复现，NCrypt 日志 0x80090016） |
| 修复：`Restart-Service cryptsvc` 后探针 OK | 0 | 环境恢复 |
| deployment-drivers 单文件重跑 | 0 | PASS（16 通过） |
| 全量 server 测试重跑 | 0 | PASS（84 文件：899 通过 / 0 失败 / 4 跳过） |
| typecheck --workspace @superagent/server | 0 | PASS |

## 状态入口清单（扫描确认）
所有映射票状态写入口均经过 `updateTask`：saveProposal、saveContractAndQueue、createAssignment、resumeFromPendingAction、watchdog pause、restart reconcile、DeliveryService（VERIFYING/REVIEWING/DELIVERED/FAILED）、budget 路径（BUDGET_EXHAUSTED/UNMETERED）、interrupt recovery。重建两遍一致由 sourceId 幂等保证。

证据：p0-019.log、p0-019-full.log、p0-019-deploydrivers-rerun.log、p0-019-deploydrivers-final.log、p0-019-full-rerun.log、dpapi-probe*.ps1

结论：P0-019 DONE。
