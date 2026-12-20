# P0-067 结果（runId: p0-067）

## 改动
- 新增 `scripts/assistant-home-fixture.mjs`：W1–W5 隔离夹具。临时数据库、固定时钟 2026-12-16 15:00 上海（=07:00Z）、两个项目（A=demo、B=other）；通过真实 Store/LocalPanelSource 入口构造，时间戳钉到固定时钟；可选 `--extra=N` 生成 N 个不同目标（分页）；双库重复初始化比对数量/事件；经 WorkItemQueryService 验证 W1–W5 初始计数；退出只清理本次临时目录。
- `apps/server/src/assistant/work-item-filter.ts`：accepted 指标修正——有步骤票的目标还需整体验收记录才计"已验收"（不含只有阶段完成缺整体验收的目标；独立工单交付即验收）。
- `apps/server/src/assistant/work-item-query.ts`：counts 的 participated 改用 participant 角色（本人明确动作，非 owner）。
- `apps/server/src/assistant/work-item-query.test.ts`：A05 用例期望更新（步骤全过缺整体验收 → accepted 0）。

## 验证结果（fixture OK，exit 0）
- deterministic: true（两次初始化同数量：items 125 / tickets 10 / events 21）
- globalCounts：created=2（W1+W3）、accepted=1（W2）、active=1（W1）、needsYou=1（W3）、participated=1（W4）
- projectA（切到 A）：created=1、accepted=1、needsYou=0
- w4Participation=2（回答+批准各一次）
- 120 条 extra ID 唯一（registerWorkItem 唯一键）

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| node scripts/assistant-home-fixture.mjs --extra=120 --json | 0 | PASS |
| npm.cmd run test --workspace @superagent/server -- src/assistant | 0 | PASS（178 通过） |

证据：p0-067.log、p0-067-json.log、p0-037-retest.log

结论：P0-067 DONE。
