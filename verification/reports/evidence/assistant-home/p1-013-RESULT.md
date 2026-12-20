# P1-013 结果（runId: p1-013）

## 改动
- 迁移 **v29**（`apps/server/src/store/schema.ts`）：`overall_acceptance_freezes` 表（id/item_id/revision/candidate_json/frozen_at）+ item+revision 索引。
- `apps/server/src/store/store.ts`：`OverallAcceptanceFreezeRecord` + `freezeOverallAcceptance`（同 item+revision 复用已冻结版本，不再变异）、`getOverallAcceptanceFreeze`。
- `apps/server/src/assistant/overall-acceptance-freeze.test.ts`（新增）：4 测试。
- `work-item-schema.test.ts`：v29 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/overall-acceptance-freeze.test.ts | 0 | PASS（4 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1094 通过 / 4 跳过） |

## 验收判定
- 冻结一次后重验读取同一版本（二次 freeze 复用，id 不变）。
- 计划修改后冻结：冻结版本保持变更前候选集合（live 集合增长不影响冻结）。
- 证据失效后冻结版本不变（旧版本不覆盖新失效，也不被失效改变）。
- 无 revision → 无冻结版本。
- 不重跑命令/不重哈希/不重调用复核模型（冻结仅持久化候选集合）。

证据：p1-013.log、p1-013-fullserver.log

结论：P1-013 DONE。
