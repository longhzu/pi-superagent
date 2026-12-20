# P0-012 结果（runId: p0-012）

## 改动
- `apps/server/src/store/schema.ts`：新增迁移 **v25**（v1–v24 未改动）：work_items（UNIQUE (project_id,origin_kind,origin_key)、owner 索引）、work_item_revisions（PK (item_id,revision)、plan_id UNIQUE）、work_item_tickets（FK tasks、UNIQUE (item_id,revision,step_id,attempt)、索引）、work_item_events（AUTOINCREMENT seq、UNIQUE (source_kind,source_id,kind)、两个索引）、work_item_reads（PK (actor,scope_key)）。无示例数据、无跨项目外键。
- 新增 `apps/server/src/store/work-item-schema.test.ts`：4 组（v25 为唯一最新版本+空库迁移+integrity/foreign_key_check；v24 形状副本升级且旧行不变、新表为空；重启不重跑且行保留；约束强制：origin 唯一、事件来源去重、工单 FK、已读游标主键）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首次测试 | 1 | FAIL：测试代码 3 处缺陷（prepare 漏 run、变量作用域）；修复测试后重跑 |
| 重跑 work-item-schema.test.ts | 0 | PASS（4 通过） |
| 相邻回归 store.test.ts + store/assistant-orchestrator.test.ts | 0 | PASS（68 通过） |
| typecheck --workspace @superagent/server（含 2 处 TS 修复） | 0 | PASS |
| src/store/work-item-schema + src/assistant 全部测试 | 0 | PASS（85 通过） |

## 迁移编号说明
设计基线 head 即 v24，实际 head 未变，使用 v25，与设计一致。

证据：p0-012.log、p0-012-regression.log、p0-012-typecheck.log

结论：P0-012 DONE。回退演练在 P0-076。
