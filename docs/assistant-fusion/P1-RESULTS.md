# P1 操作可靠性结果报告

runId: p1-021（2026-12-20 迁移复核与补验） · 复核主机 `WIN-BLT8F94LFFC` · 分支 `main` · 未提交、未推送  
设计基线 Git: `75b1f48da7688ac4e43860bb83fff56576eb6a25`

迁移来源与最终整体判定见 [MIGRATION-AUDIT-20261220.md](MIGRATION-AUDIT-20261220.md)。

## 1. 当前结论

P1-001–P1-021 全部 `DONE`。补验使用隔离服务、真实 Chromium 页面、真实 HTTP、可控 Worker 管道、临时 SQLite 数据库和注入的通知适配器，最终 **25/25 PASS、退出码 0**。验证覆盖歧义澄清到计划、多票部分停止、过期确认重绑、断线重试、崩溃回执、候选失效与统计回减、审批不丢、通知 outbox、重启幂等和键盘/页面证据。

本次验收没有启用真实外部邮件/webhook 或付费模型；这不是 P1-021 的替代验收对象，相关外渠道状态仍如实保留 `NOT_RUN`。

## 2. 迁移编号

P1 在 P0 v25 之后使用以下增量迁移，未改写 P0 迁移：

| 版本 | 任务 | 内容 |
|---:|---|---|
| v26 | P1-003 | `goal_drafts` |
| v27 | P1-007 | `stop_confirmations` |
| v28 | P1-010 | `ticket_stop_receipts` |
| v29 | P1-013 | `overall_acceptance_freezes` |
| v30 | P1-018 | `notification_outbox` |
| v36 | P1-019 | `notification_outbox` 持久派发租约与尝试次数加固 |

当前 [schema.ts](../../apps/server/src/store/schema.ts) 最新版本为 v38；v31–v35、v37、v38 属于 P2，不改写 P1 的迁移。

## 3. P1-001–P1-021 逐卡判定

| 任务 | 判定 | 行为与证据 |
|---|---|---|
| P1-001 | PASS | 规则型歧义分类、单问题与破坏性目标拦截；[p1-001-RESULT.md](../../verification/reports/evidence/assistant-home/p1-001-RESULT.md) |
| P1-002 | PASS | 模型调用前拦截歧义目标，零计划/零工单/零模型调用；[p1-002-RESULT.md](../../verification/reports/evidence/assistant-home/p1-002-RESULT.md) |
| P1-003 | PASS | v26 可恢复 `goal_drafts`，同会话复用且不计入目标；[p1-003-RESULT.md](../../verification/reports/evidence/assistant-home/p1-003-RESULT.md) |
| P1-004 | PASS | 明确回答、拒绝、裸确认重问与重放幂等；[p1-004-RESULT.md](../../verification/reports/evidence/assistant-home/p1-004-RESULT.md) |
| P1-005 | PASS | 停止模式、票集/版本/token 校验与过期集合拒绝；[p1-005-RESULT.md](../../verification/reports/evidence/assistant-home/p1-005-RESULT.md) |
| P1-006 | PASS | 服务端停止预览列出全部在途票与未派发步骤；[p1-006-RESULT.md](../../verification/reports/evidence/assistant-home/p1-006-RESULT.md) |
| P1-007 | PASS | v27 服务端确认绑定 revision、mode、票集与 token；[p1-007-RESULT.md](../../verification/reports/evidence/assistant-home/p1-007-RESULT.md) |
| P1-008 | PASS | 停止后续派发保留在途票，重放与过期确认受控；[p1-008-RESULT.md](../../verification/reports/evidence/assistant-home/p1-008-RESULT.md) |
| P1-009 | PASS | 逐票停止适配、部分失败、unknown 与越权零调用；[p1-009-RESULT.md](../../verification/reports/evidence/assistant-home/p1-009-RESULT.md) |
| P1-010 | PASS | v28 append-only 停止回执与仅可重试项的显式重试；[p1-010-RESULT.md](../../verification/reports/evidence/assistant-home/p1-010-RESULT.md) |
| P1-011 | PASS | 停止预览/确认 API、CSRF、过期重确认与停止面板组件测试；[p1-011-RESULT.md](../../verification/reports/evidence/assistant-home/p1-011-RESULT.md) |
| P1-012 | PASS | 整体验收候选集合与通过条件，单票交付不等于整体通过；[p1-012-RESULT.md](../../verification/reports/evidence/assistant-home/p1-012-RESULT.md) |
| P1-013 | PASS | v29 整体验收候选冻结，同版本重放不漂移；[p1-013-RESULT.md](../../verification/reports/evidence/assistant-home/p1-013-RESULT.md) |
| P1-014 | PASS | 按冻结候选执行整体验收并复用权威证据；[p1-014-RESULT.md](../../verification/reports/evidence/assistant-home/p1-014-RESULT.md) |
| P1-015 | PASS | 整体验收事实权威派生 `ACCEPTED`，不由 plan COMPLETED 推导；[p1-015-RESULT.md](../../verification/reports/evidence/assistant-home/p1-015-RESULT.md) |
| P1-016 | PASS | 证据失效后撤销 `ACCEPTED`、保留历史并可重验；[p1-016-RESULT.md](../../verification/reports/evidence/assistant-home/p1-016-RESULT.md) |
| P1-017 | PASS | 通知意图 DTO 与稳定、无密钥的 sha256 去重键；[p1-017-RESULT.md](../../verification/reports/evidence/assistant-home/p1-017-RESULT.md) |
| P1-018 | PASS | v30 事务型 outbox、唯一去重键与回滚测试；[p1-018-RESULT.md](../../verification/reports/evidence/assistant-home/p1-018-RESULT.md) |
| P1-019 | PASS | 幂等派发、失败重试、逐渠道回执与 v36 持久租约加固；[p1-019-RESULT.md](../../verification/reports/evidence/assistant-home/p1-019-RESULT.md) |
| P1-020 | PASS | 多个审批/决定不因合并或已读误吞；[p1-020-RESULT.md](../../verification/reports/evidence/assistant-home/p1-020-RESULT.md) |
| P1-021 | PASS | 真实 Chromium、HTTP 和可控 Worker 端到端 25/25；[p1-021-RESULT.md](../../verification/reports/evidence/assistant-home/p1-021-RESULT.md)、[p1-021-reliability-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-reliability-20261220.log) |

## 4. P1-021 最终实跑

主命令：`node scripts/assistant-reliability-acceptance.mjs`  
退出码：`0`  
汇总：`25/25 P1-021 reliability checks PASS`

结果与证据：

- [p1-021-reliability-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-reliability-20261220.log)
- [p1-021-reliability-result.json](../../verification/reports/evidence/assistant-home/p1-021/p1-021-reliability-result.json)
- [p1-021-network.json](../../verification/reports/evidence/assistant-home/p1-021/p1-021-network.json)
- 8 张真实页面截图位于 [p1-021](../../verification/reports/evidence/assistant-home/p1-021/)：停止预览、过期刷新、部分回执、重试完成、重开回执、首页已验收、失效、重新验收。

关键实测包括：

- 真实页面未替用户预选停止范围；过期确认返回 409，且 Worker 调用和确认记录均为 0。
- 多票停止中一票停止、一票失败；显式重试只处理可重试票，最终回执状态和持久化任务状态一致。
- 进程在停止处理中崩溃后，`processing` 回执保留；重启后保守标为不可自动重试，显式重放保持幂等。
- 新验收、审批、outbox 和统计在重启后保持；候选失效会扣回 UI 已验收数，重新验证后按新事件恢复。
- `PRAGMA integrity_check=ok`，外键检查为 0。

旧隔离脚本 `node scripts/assistant-home-p1-e2e.mjs` 仍为 9/9 PASS，作为独立兼容回归保留在 [p1-021-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-migration-v38-20261220.log)。

## 5. 最终复核命令

| 命令 | 退出码 | 结果 | 证据 |
|---|---:|---|---|
| `node scripts/assistant-reliability-acceptance.mjs` | 0 | 25/25 PASS | [p1-021-reliability-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-reliability-20261220.log) |
| `node scripts/assistant-home-p1-e2e.mjs` | 0 | 9/9 链路 PASS | [p1-021-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-migration-v38-20261220.log) |
| P1 模块回归（18 文件） | 0 | 161 测试 PASS | [p1-modules-review-20261220.log](../../verification/reports/evidence/assistant-home/p1-modules-review-20261220.log) |
| `npm.cmd run check` | 0 | 全 workspace 类型、构建、测试与 harness PASS | [check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log) |
| `node docs/assistant-fusion/build.mjs --p0` | 0 | 完整构建、测试、harness 与 P0 smoke PASS | [final-build-p0-complete-20261220.log](../../verification/reports/evidence/assistant-home/final-build-p0-complete-20261220.log) |

## 6. 未运行与边界

| 项 | 判定 | 说明 |
|---|---|---|
| 真实邮件/webhook/外部 Worker 或付费模型 | NOT_RUN | P1-021 使用可控 Worker 与注入适配器；生产外渠道未授权，也未发送真实消息。 |
| Linux 平台实跑 | NOT_RUN | 本机无 WSL 发行版，且任务禁止 push 触发 CI；跨平台路径由模块测试覆盖。 |

## 7. 已知边界与回退

- 不连接生产库、不部署、不调用真实付费模型；所有写入均在临时数据库。
- 停止操作不承诺回滚已经发生的外部副作用；无法证明时保留 `processing`/`unknown` 并要求人工处理。
- 回退首先关闭 `PI_SUPERAGENT_ASSISTANT_HOME_V2` 展示开关；P1 增量迁移只追加，不覆盖旧记录。
- 关闭新界面回退仍保留旧首页/旧 API；详细 v24→v38 回退演练见 [P0-RESULTS.md](P0-RESULTS.md) 与 [p0-076-RESULT.md](../../verification/reports/evidence/assistant-home/p0-076-RESULT.md)。

## 8. 证据索引

- 逐卡结果：`p1-001-RESULT.md` 至 `p1-021-RESULT.md`。
- 最终端到端证据：[p1-021-RESULT.md](../../verification/reports/evidence/assistant-home/p1-021-RESULT.md)、[p1-021-reliability-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-reliability-20261220.log)、[p1-021 结果目录](../../verification/reports/evidence/assistant-home/p1-021/)。
- 脚本入口：[assistant-reliability-acceptance.mjs](../../scripts/assistant-reliability-acceptance.mjs)、[assistant-home-p1-e2e.mjs](../../scripts/assistant-home-p1-e2e.mjs)。

任务状态见 [03-ATOMIC-TASKS.md](03-ATOMIC-TASKS.md)。
