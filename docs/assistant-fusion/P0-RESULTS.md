# P0 实施报告

runId: p0-077（2026-12-20 迁移复核） · 复核主机 WIN-BLT8F94LFFC（历史执行主机 PC-20260921OWHQ） · 分支 main · 未推送  
设计基线 Git: `75b1f48da7688ac4e43860bb83fff56576eb6a25`（工作区实现，HEAD 未变化）

本次迁移前后证据与未完成项见 [MIGRATION-AUDIT-20261220.md](MIGRATION-AUDIT-20261220.md)。

## 1. 范围与完成度

P0 任务卡 P0-001–P0-077 均已登记 DONE。Windows 实施、自动化检查和脱敏夹具页面证据已留存；Linux 实际运行、真实付费模型/Worker 工程联调等未执行项仍按 NOT_RUN 记录，不能把本报告解释为所有平台与真实评测均已通过。P1、P2 的当前阶段结果分别见 [P1-RESULTS.md](P1-RESULTS.md) 和 [P2-RESULTS.md](P2-RESULTS.md)。

## 2. 迁移编号

P0 新增唯一迁移 **v25**（[schema.ts](../../apps/server/src/store/schema.ts)），不改动 v24 及以前。五张账本表：
`work_items`、`work_item_revisions`、`work_item_tickets`、`work_item_events`、`work_item_read_cursors`。

后续增量迁移未改写 v25：P1 使用 v26–v30、v36；P2 使用 v31–v35、v37、v38。当前 `schema.ts` 最新版本为 **v38**。2026-12-20 的最终迁移复核从 v24 形状库增量迁移到 v38，`integrity_check=ok`、`foreign_key_check=clean`，并确认 v25 数据仍可读、重启计数不变、开关回退后旧形状可用。

## 3. 编译命令与退出码

下表为 P0 交付时的完整构建记录；当前工作区已继续叠加 P1/P2，完整测试总数因此高于 P0 交付时。

| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd ci | 0 | 安装成功（package-lock 与 lock 一致） |
| npm.cmd run typecheck --workspace @superagent/server / web | 0 | 通过 |
| npm.cmd run build --workspace @superagent/server / web | 0 | 通过 |
| node docs/assistant-fusion/build.mjs --p0 | 0 | PASS（typecheck+build+全测试+verify:harness+smoke --p0） |
| npm.cmd run check | 0 | PASS |

2026-12-20 最终迁移复核命令（均在本机当前工作区执行）：

| 命令 | 退出码 | 结果 | 证据 |
|---|---:|---|---|
| `npm.cmd run check` | 0 | typecheck、build、全测试、harness 全部通过 | [check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log) |
| `node docs/assistant-fusion/build.mjs --p0` | 0 | 完整构建、测试、harness 与 P0 smoke 通过 | [final-build-p0-complete-20261220.log](../../verification/reports/evidence/assistant-home/final-build-p0-complete-20261220.log) |
| `node scripts/assistant-home-api-acceptance.mjs` | 0 | PASS（7/7 场景） | [p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log) |
| `node scripts/assistant-home-rollback-rehearsal.mjs` | 0 | PASS（v24→v38、完整性/外键、重启、开关回退） | [p0-076-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-076-migration-v38-20261220.log) |

## 4. 各工作区通过/失败/跳过（2026-12-20 最终迁移复核）

| 工作区 | 通过 | 失败 | 跳过 |
|---|---|---|---|
| server | 1288 | 0 | 0（文件 132） |
| web | 97 | 0 | 0（文件 10） |
| worker-agent | 59 | 0 | 1（文件 10） |
| contracts | 10 | 0 | 0 |

## 5. A01–A10 判定

编号严格按 [README.md](README.md#acceptance) 的验收样本排列。表中的 PASS 表示当前证据覆盖了该项的代码、HTTP/服务或页面断言；未运行的真实设备和外部平台另列于第 8 节。

| 验收项 | 判定 | 已执行证据与边界 |
|---|---|---|
| A01 空库、普通入口与旧页 | PASS | [p0-044-048-RESULT.md](../../verification/reports/evidence/assistant-home/p0-044-048-RESULT.md) 验证空 `home` 零写与 API 开关；[p0-055-RESULT.md](../../verification/reports/evidence/assistant-home/p0-055-RESULT.md)、[p0-066-RESULT.md](../../verification/reports/evidence/assistant-home/p0-066-RESULT.md) 验证原入口保留及旧页/新页切换；[old-assistant-page.png](../../verification/reports/evidence/assistant-home/baseline/old-assistant-page.png) 留存旧页截图。空库新首页主要以 API/组件测试覆盖，未单独保存空态截图。 |
| A02 W1–W5 口径、下钻与 120 条分页 | PASS | [p0-067-json.log](../../verification/reports/evidence/assistant-home/p0-067-json.log) 记录含 120 条附加目标的确定性夹具（125 items）；[p0-068-RESULT.md](../../verification/reports/evidence/assistant-home/p0-068-RESULT.md) 与 [p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log) 验证首页、列表和详情同口径；[p0-049-051-RESULT.md](../../verification/reports/evidence/assistant-home/p0-049-051-RESULT.md) 的零模型进度问答测试复用同一统计/首页快照；[work-item-query.test.ts](../../apps/server/src/assistant/work-item-query.test.ts) 逐页遍历 120 条无重漏；[02-metric-drilldown.png](../../verification/reports/evidence/assistant-home/browser/02-metric-drilldown.png) 为页面下钻截图。浏览器截图展示 6 条抽屉数据，120 条遍历由自动化测试完成。 |
| A03 上海自然日、周与月界 | PASS | [work-item-period.test.ts](../../apps/server/src/assistant/work-item-period.test.ts) 覆盖 `15:59:59Z`/`16:00:00Z`、周一开始的周界、跨月/闰月；[p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log) 验证 HTTP `custom` 日界只落入上海当日数据。 |
| A04 撤回证据与次日重验 | PASS | [p0-068-RESULT.md](../../verification/reports/evidence/assistant-home/p0-068-RESULT.md) 与复核日志验证撤验后当日 `accepted=0` 且撤回可见；[work-item-query.test.ts](../../apps/server/src/assistant/work-item-query.test.ts) 的“撤回后次日重验”用例已修正并实跑：旧日为 0、新日为 1，两次 `delivered` 历史均保留（见 [check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log)）。 |
| A05 整体验收缺口与取消在途 | PASS | [p0-068-RESULT.md](../../verification/reports/evidence/assistant-home/p0-068-RESULT.md) 的 `A05-gap` 展示步骤全过但缺整体验收仍为待验收；`A05-cancel` 展示“已停止后续安排，仍有 1 项在执行”；[03-detail-evidence.png](../../verification/reports/evidence/assistant-home/browser/03-detail-evidence.png) 与 [p0-069-074-RESULT.md](../../verification/reports/evidence/assistant-home/p0-069-074-RESULT.md) 留存详情/证据抽屉。 |
| A06 重放、崩溃、两次回填、重启与独立新要求 | PASS | [p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log) 验证同一消息重放与两遍回填幂等；[p0-028-RESULT.md](../../verification/reports/evidence/assistant-home/p0-028-RESULT.md) 覆盖派工后绑定前崩溃、事务回滚、重启及并发对账；[work-item-backfill.test.ts](../../apps/server/src/assistant/work-item-backfill.test.ts) 验证两个同标题计划仍是两个独立目标，不按标题误吞。 |
| A07 跨项目、鉴权、CSRF 与过期快照 | PASS | [p0-044-048-RESULT.md](../../verification/reports/evidence/assistant-home/p0-044-048-RESULT.md) 覆盖无权 ID、无 CSRF 403、过期 snapshot 409；[p0-053-RESULT.md](../../verification/reports/evidence/assistant-home/p0-053-RESULT.md)、[p0-054-RESULT.md](../../verification/reports/evidence/assistant-home/p0-054-RESULT.md) 验证跨 scope 迟到响应丢弃；[p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log) 的 `A07` 为真实 HTTP 复核。 |
| A08 零模型进度问答与断线保留状态 | PASS | [p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log) 记录纯读 `read delta=0`；[p0-049-051-RESULT.md](../../verification/reports/evidence/assistant-home/p0-049-051-RESULT.md) 验证“做到哪了/上周做了什么”走零模型事实回答；[04-disconnect.png](../../verification/reports/evidence/assistant-home/browser/04-disconnect.png) 保留最后结果与同步时间，[p0-063-RESULT.md](../../verification/reports/evidence/assistant-home/p0-063-RESULT.md) 覆盖 offline/online 转换。 |
| A09 草稿/位置/未读、键盘、读屏、IME 与 360px | PASS | [p0-061-RESULT.md](../../verification/reports/evidence/assistant-home/p0-061-RESULT.md)–[p0-065-RESULT.md](../../verification/reports/evidence/assistant-home/p0-065-RESULT.md) 验证草稿和阅读位置恢复、轮询不提升已读、焦点圈闭/Esc、文字非颜色单信号与窄屏样式；[05-narrow-360.png](../../verification/reports/evidence/assistant-home/browser/05-narrow-360.png) 记录 `scrollWidth=360=clientWidth`。实际读屏语音输出与物理输入法组词未实机运行，见第 8 节。 |
| A10 升级、备份与开关回退 | PASS | [p0-012-RESULT.md](../../verification/reports/evidence/assistant-home/p0-012-RESULT.md) 覆盖 v24→v25 升级；[p0-066-RESULT.md](../../verification/reports/evidence/assistant-home/p0-066-RESULT.md) 覆盖开关切换；[p0-076-RESULT.md](../../verification/reports/evidence/assistant-home/p0-076-RESULT.md) 为原始三阶段演练；[p0-076-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-076-migration-v38-20261220.log) 在 v38 当前树上复核备份、迁移、完整性、重启和开关回退均通过。 |

## 6. 截图证据（至少三张，脱敏夹具数据）

| 文件 | 场景 |
|---|---|
| [01-current-task.png](../../verification/reports/evidence/assistant-home/browser/01-current-task.png) | 当前任务（焦点卡 + 期间统计） |
| [02-metric-drilldown.png](../../verification/reports/evidence/assistant-home/browser/02-metric-drilldown.png) | 统计下钻（历史抽屉 + 分页） |
| [03-detail-evidence.png](../../verification/reports/evidence/assistant-home/browser/03-detail-evidence.png) | 目标详情与证据抽屉 |
| [04-disconnect.png](../../verification/reports/evidence/assistant-home/browser/04-disconnect.png) | 断线保留最后结果与时间 |
| [05-narrow-360.png](../../verification/reports/evidence/assistant-home/browser/05-narrow-360.png) | 360px 窄屏无横向溢出 |

## 7. 改动文件（P0 交付时；非当前全量 git status）

修改（20）：`.github/workflows/linux-regression.yml`、`apps/server/src/{app,app.test,config,config.test,index}.ts`、`apps/server/src/assistant/assistant-service.{ts,test}`、`apps/server/src/delivery/delivery-service.ts`、`apps/server/src/store/{schema,store}.ts`、`apps/server/vitest.config.ts`、`apps/web/{package.json,vite.config.ts}`、`apps/web/src/{App.tsx,api.ts,api.test.ts,styles.css}`、`package-lock.json`、`packages/contracts/src/index.ts`。

新增（关键）：`apps/server/src/assistant/work-item-*.ts`（status/progress/focus/snapshot/period/scope/filter/cursor/validation/acceptance/projector/query/backfill/coverage + 测试）、`progress-intent.ts`、`assistant-home-api.test.ts`、`delivery/work-item-delivery.test.ts`、`store/work-item-*.test.ts`；`packages/contracts/src/work-items.ts` + 测试；`apps/web/src/assistant/*`（state/use-assistant-home/local-state/FocusReport/DecisionList/MetricSummary/HistoryDrawer/EvidenceDrawer/AssistantHome + 测试）、`AssistantPage.test.ts`；`scripts/assistant-home-{fixture,api-acceptance,browser-server,rollback-rehearsal,isolate}.mjs`。

## 8. 已知限制与未运行项

| 项 | 判定 | 原因与证据 |
|---|---|---|
| Linux 实际回归/CI | NOT_RUN | 本机 WSL 无发行版，CI 触发需要 push；工作流结构已检查，Windows 同构运行通过。[p0-075-RESULT.md](../../verification/reports/evidence/assistant-home/p0-075-RESULT.md) |
| 读屏实际语音输出与物理 IME 组词 | NOT_RUN | 以 ARIA/键盘/输入事件与组件测试代替，未在真实读屏软件和物理输入法上采集输出。 |
| 真实付费模型与 Worker 工程联调 | NOT_RUN | 非 P0 前置；P0 使用拒绝上游和隔离夹具，不消耗真实额度。 |
| DPAPI CurrentUser 环境性波动 | 环境限制 | Windows 上曾间歇出现“拒绝访问”，重启 vaultsvc/cryptsvc 后恢复；随后 P0 完整检查通过。 |
| 后续 P1-021 与 P2-018 补验 | PASS（外部条件除外） | P1-021 真实浏览器/HTTP/可控 Worker 25/25；P2-018 真实 Arca Windows 核心闭环 21 PASS / 0 FAIL / 1 NOT_RUN（Linux）。详见 [P1-RESULTS.md](P1-RESULTS.md) 与 [P2-RESULTS.md](P2-RESULTS.md)。 |

## 9. 回退步骤

1. 备份：`VACUUM INTO` 一致性快照（非 WAL 主文件复制），记录 SHA-256。
2. 迁移：真实 Store 从 v24 增量迁移至当前最新版本（P0 时为 v25，当前为 v38）；`integrity_check`/`foreign_key_check`；重启计数不变。
3. 回退：关 `PI_SUPERAGENT_ASSISTANT_HOME_V2`（展示开关），旧首页/旧 API 原样；新账本继续写；不用旧备份覆盖已有 v25 记录的库。
4. 演练证据：[p0-076-RESULT.md](../../verification/reports/evidence/assistant-home/p0-076-RESULT.md)（原始 v25 三阶段 PASS）及 [p0-076-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-076-migration-v38-20261220.log)（当前 v38 迁移复核 PASS）。

## 10. 证据索引

证据根目录为 [verification/reports/evidence/assistant-home](../../verification/reports/evidence/assistant-home/)。入口包括：

- [baseline/P0-001-RESULT.md](../../verification/reports/evidence/assistant-home/baseline/P0-001-RESULT.md) 与 [p0-002/P0-002-RESULT.md](../../verification/reports/evidence/assistant-home/p0-002/P0-002-RESULT.md)：基线、环境与旧页截图。
- 单卡结果（如 `p0-003-RESULT.md`…`p0-035-RESULT.md`、`p0-052-RESULT.md`…`p0-055-RESULT.md`、`p0-061-RESULT.md`…`p0-068-RESULT.md`、`p0-075-RESULT.md`、`p0-076-RESULT.md`）及分组结果（`p0-036-043-RESULT.md`、`p0-044-048-RESULT.md`、`p0-049-051-RESULT.md`、`p0-056-060-RESULT.md`、`p0-069-074-RESULT.md`）：逐卡实现、命令与退出码。
- [check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log)、[final-build-p0-complete-20261220.log](../../verification/reports/evidence/assistant-home/final-build-p0-complete-20261220.log)、[p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log)、[p0-076-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-076-migration-v38-20261220.log)：本次迁移复核证据。
- [browser](../../verification/reports/evidence/assistant-home/browser/)：5 张脱敏页面截图及页面脚本。

任务状态见 [03-ATOMIC-TASKS.md](03-ATOMIC-TASKS.md)。
