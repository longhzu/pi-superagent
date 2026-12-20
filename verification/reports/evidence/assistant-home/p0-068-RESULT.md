# P0-068 结果（runId: p0-068）

## 改动
- 新增 `scripts/assistant-home-api-acceptance.mjs`：真实构建服务 + 临时库 + 隔离拒绝上游 + 固定锚定时钟的 W1–W5 夹具；每个场景独立重置（独立临时目录与子进程）；直接核对首页、清单、详情、对话与账本。
- `scripts/assistant-home-fixture.mjs`：seed 增加 anchorMs 锚定（导出 timesFor），触发器置 ROUTED 防止 live Router 覆盖钉住的状态。
- `apps/server/src/assistant/work-item-projector.ts`：最新尝试归一（同一步骤旧重试不覆盖最新有效交付）；独立工单有效交付即 ACCEPTED（步骤票需整体验收）。
- `apps/server/src/assistant/work-item-filter.ts`：accepted 指标对步骤票要求整体验收记录。
- `apps/server/src/assistant/work-item-query.ts`：participated 计数用 participant 角色。

## 场景结果（7/7 PASS，exit 0）
| 场景 | 结果 | 关键证据 |
|---|---|---|
| W1-W5/A02/A03 | PASS | created=2 accepted=1 active=1 needsYou=1 participated=1；W1 ACTIVE 正在验证 2/4；custom 日界只含当日创建；下钻集合=计数 |
| A08-zero-model | PASS | 纯读 delta=0（首页/清单/brief 零上游调用） |
| A04 | PASS | 撤验后 accepted=0，历史保留撤回标记 |
| A05-gap | PASS | 步骤全过缺整体验收 → BLOCKED ["待整体验收"]，非 ACCEPTED |
| A05-cancel | PASS | 取消后 note="已停止后续安排，仍有 1 项在执行" |
| A06 | PASS | 重放同一消息返回同一存储消息、消息数=1；回填两遍第二遍 0 |
| A07 | PASS | 跨项目不泄漏、无 CSRF 写入 403、过期 snapshot 409 |

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| node scripts/assistant-home-api-acceptance.mjs | 0 | PASS（7/7） |
| npm.cmd run test --workspace @superagent/server -- src/assistant | 0 | PASS（178 通过，投影/过滤/查询改动后） |

调试记录：启动恢复会改动 VERIFYING 票 → 场景内重钉；Router 覆盖钉住状态 → 触发器置 ROUTED；A06 路由不暴露 replayed 字段 → 改按消息 ID 与消息数断言。

证据：p0-068.log

结论：P0-068 DONE。
