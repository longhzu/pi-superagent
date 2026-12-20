# P0-025 结果（runId: p0-025）

## 改动
- `apps/server/src/assistant/work-item-backfill.ts`：新增 `backfillStandaloneItems`——仅对来源事件、服务端归属和项目都能证明的历史独立工单建立一对一 standalone 目标（origin_key=来源事件 ID，保留原请求文本与真实创建时间）；外部来源、缺 actor、缺项目、多候选一律 unmapped 留给隔离规则，不按当前登录人认领。
- 同文件测试新增 3 组（可证明样本映射且 owner/原话正确、不可证明 unmapped 不认领、两遍幂等）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（mapping + backfill 合并运行） | 0 | PASS（13 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

误判控制：外部事件（sourceKind=github）与缺 actor 事件均 unmapped；不虚造步骤（acceptance=[]，role=standalone）。

证据：p0-024-025.log

结论：P0-025 DONE。账本与回填批次（P0-012–P0-028）还剩 P0-026–P0-028。
