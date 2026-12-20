# P0-035 结果（runId: p0-035）

## 改动
- 新增 `apps/server/src/assistant/work-item-cursor.ts`：`createPagedCursorService`——游标绑定 actor、scope、筛选计划 digest、snapshot（含水位/有效期）与末项位置；续页仅当边界未变，否则 null（调用方映射 SNAPSHOT_STALE）；cursor 为 base64url，非签名（签名在 snapshot）；`continuationClause` keyset 谓词（时间降序、ID 降序，无 offset）。
- 新增 `apps/server/src/assistant/work-item-cursor.test.ts`：8 组（首页、续页位置、换 actor、换筛选/项目、水位过期、篡改、快照过期、base64url 明文检查）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（cursor） | 0 | PASS（8 通过） |
| typecheck（与 P0-034 合并） | 0 | PASS |

120 条逐页合并无重漏在 P0-034 的 runPlan 分页中验证；翻页中新增/撤验 409 由水位判定覆盖。

证据：p0-035.log

结论：P0-035 DONE。
