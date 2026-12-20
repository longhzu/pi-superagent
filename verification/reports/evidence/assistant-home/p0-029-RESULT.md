# P0-029 结果（runId: p0-029）

## 改动
- `apps/server/src/store/store.ts`：
  - 新增 `readSnapshot(fn)`：BEGIN DEFERRED（非 IMMEDIATE），慢读不独占写锁；嵌套读复用外层快照；写事务（transaction()）在快照内被拒绝；回调抛错后 ROLLBACK 且连接可继续用；`inReadSnapshot` 可观察。
  - `transaction()` 在只读快照内且非嵌套时抛出明确错误。
- 新增 `apps/server/src/store/work-item-snapshot-read.test.ts`：6 组（多表同一视图、回调内写被拒且连接可用、抛错回滚可续用、嵌套复用、快照后普通写仍提交、未知 item 拒绝）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（snapshot-read） | 0 | PASS（6 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-029.log

结论：P0-029 DONE。查询聚合（P0-035+）将使用该原语。
