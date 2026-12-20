# P1-021 结果（runId: p1-021，2026-12-20 迁移复核与补验）

- 复核主机：`WIN-BLT8F94LFFC`；历史执行主机：`PC-20260921OWHQ`。
- 设计基线：`75b1f48da7688ac4e43860bb83fff56576eb6a25`；本轮改动位于未提交工作树。
- 结论：**P1-021 DONE**。使用真实 Chromium 页面、真实 HTTP、可控 Worker 管道、临时 SQLite 数据库与注入的通知适配器完成闭环验收。

## 命令与结果

| 命令 | 退出码 | 结果 | 证据 |
|---|---:|---|---|
| `node scripts/assistant-reliability-acceptance.mjs` | 0 | **25/25 PASS** | [p1-021-reliability-20261220.log](p1-021-reliability-20261220.log)、[结果 JSON](p1-021/p1-021-reliability-result.json)、[网络日志](p1-021/p1-021-network.json) |
| `node scripts/assistant-home-p1-e2e.mjs` | 0 | 9/9 隔离链路 PASS | [p1-021-migration-v38-20261220.log](p1-021-migration-v38-20261220.log) |

## 主要验收行为

| 行为 | 观测 |
|---|---|
| 停止确认与过期绑定 | 页面没有替用户预选停止范围；确认过期返回 `409`，Worker 调用和确认记录均为 0，随后重新读取当前预览再确认 |
| 多票部分停止 | `A=stopped`、`B=failed`，仍有一票在途；数据库状态与逐票回执一致 |
| 显式重试与幂等 | 只重试可重试票；同一停止请求重放不再派发或重复写回执 |
| 崩溃与重启恢复 | 请求到达可控 Worker 后模拟崩溃，保留 `processing` 回执；租约过期并重启后保守标记为 `INTERRUPTED`，不会把未知结果改写成成功 |
| 整体验收与统计 | 明确整体验收后进入 `ACCEPTED`；候选失效会回减 UI 已验收统计，重新验证后按新事件恢复并保留历史 |
| 审批与通知 outbox | 两个不同审批均保留；重启后 outbox 不丢失；幂等派发不吞新审批，也不重复发送旧事实 |
| 真实页面证据 | 键盘聚焦、停止、409 刷新、重试和重新打开回执均由 Chromium 操作，并留下请求状态与截图 |
| 数据库完整性 | 恢复完成后 `PRAGMA integrity_check=ok`，外键检查为 0 |

完整 25 项明细见 [p1-021-reliability-result.json](p1-021/p1-021-reliability-result.json)；逐请求证据见 [p1-021-network.json](p1-021/p1-021-network.json)。

## 真实页面截图

以下文件均位于 [p1-021](p1-021/)：

- `p1-stop-preview.png`
- `p1-stop-stale-refresh.png`
- `p1-stop-partial-receipt.png`
- `p1-stop-retry-complete.png`
- `p1-stop-receipt-after-reopen.png`
- `p1-home-accepted.png`
- `p1-home-invalidated.png`
- `p1-home-reaccepted.png`

## 边界

- 本轮使用可控 Worker 和注入的通知适配器，没有启用真实邮件、webhook、外部 Worker 或付费模型；这些生产外部渠道为 `NOT_RUN`。
- Linux 平台实跑为 `NOT_RUN`：本机无 WSL 发行版，且任务禁止 push 触发 CI。
- 不连接生产数据库、不部署、不发送外部消息；全部写入都在临时数据库和隔离服务中。

阶段汇总见 `docs/assistant-fusion/P1-RESULTS.md`，迁移总审计见 `docs/assistant-fusion/MIGRATION-AUDIT-20261220.md`。
