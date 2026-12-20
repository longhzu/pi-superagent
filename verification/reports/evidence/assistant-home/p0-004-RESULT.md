# P0-004 结果（runId: p0-004）

## 改动
- 新增 `packages/contracts/src/work-items.ts`：冻结 P0 共享 DTO——WorkItemState（ACCEPTED/CANCELLED/NEEDS_YOU/BLOCKED/ACTIVE/QUEUED）、角色/指标/期间/来源/工单角色枚举、WorkItemStep/EvidenceRef/Activity/Summary/Focus/Counts/Change/Decision、HomeResponse、ListPage、DetailResponse、ReadCursorRequest、错误码与 HTTP 状态映射（SNAPSHOT_STALE→409 等）。字段与架构书第 6 节示例响应一致。
- `packages/contracts/src/index.ts`：仅加 `export * from "./work-items.js"`。
- 新增 `packages/contracts/test/work-items.test.ts`：枚举完整性、空 home、空列表、无步骤目标（done/total=null）、带证据详情、已读请求共 5 组编译夹具。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/contracts | 0 | PASS（7 通过，含既有 canonical 2 项） |
| npm.cmd run typecheck（全部 workspace） | 0 | PASS |
| npm.cmd run build --workspace @superagent/contracts | 0 | PASS |

注：首次测试失败因 node --test --experimental-strip-types 不解析 .js→.ts 导入；测试改为直接导入 src/work-items.ts 后通过（生产导入路径不变）。

证据：p0-004.log

结论：P0-004 DONE。
