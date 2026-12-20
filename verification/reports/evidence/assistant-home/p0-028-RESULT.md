# P0-028 结果（runId: p0-028）

## 改动
- 新增 `apps/server/src/store/work-item-durability.test.ts`：7 组，每场景至少两遍：
  1. v24 形状库升级 v25 → 两轮完整对账，第二轮零变化，integrity/foreign_key 通过；
  2. 同一消息两次建计划 → 一个目标/一个 revision/一个计划；
  3. 事件来源重放两遍 → 一条事件；
  4. 崩溃点 1（submit 后、回写前）×2 → 一个映射、一个 Ticket；
  5. 崩溃点 2（建单事务内崩溃）×2 → 无半状态；
  6. 重启 → 计数/事件/游标不变；
  7. 对账期间并发新写入 → 不重不漏。
- `apps/server/src/store/store.ts`：`close()` 幂等（重复关闭不抛）。
- 修正两个过时测试期望（P0-021 后独立工单有 standalone 映射）：ticket-events 与 participation 的"未映射"用例改为真正无映射的直接插入票。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 durability | 1 | FAIL：3 处测试缺陷（rmSync EPERM、tasks 期望、TDZ）；修复后重跑 |
| 重跑 durability | 0 | PASS（7 通过） |
| 相邻回归 src/assistant + src/store + src/delivery | 0 | PASS（30 文件 267 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-028.log、p0-028-regression.log

结论：P0-028 DONE。账本与回填批次（P0-012–P0-028）全部完成。
