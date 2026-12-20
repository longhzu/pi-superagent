# P0-076 结果（runId: p0-076）

## 演练（副本，不触生产）
新增 `scripts/assistant-home-rollback-rehearsal.mjs`，三阶段：

**Phase A（备份→迁移→检查→重启）**
- v24 形状库（含 legacy 计划）→ `VACUUM INTO` 一致性备份（非 WAL 主文件复制），SHA-256=`52bb3972…5a40b`。
- 真实 Store 迁移至 v25：`integrity_check=ok`、`foreign_key_check=clean`、v25 行=1。
- 回填 legacy 计划 processed=1 created=1；迁移后写入新记录。
- 重启后计数不变：items=2 revisions=2 events=1。

**Phase B（备份保留旧形状）**
- 备份仍为 v24（无 v25），legacy 计划=1；旧程序可打开。

**Phase C（开关回退）**
- 开关关：旧 stats 形状正常（tickets/plans 字段不变）。
- 开关关时写入的新记录在开关开后可见（items 2→3），无重复、无覆盖。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| node scripts/assistant-home-rollback-rehearsal.mjs | 0 | PASS（全阶段） |

边界确认：不复制活动 WAL 主文件；不用旧备份覆盖已有 v25 记录的库；回退只关展示开关，新账本继续写。

证据：p0-076.log

结论：P0-076 DONE。
