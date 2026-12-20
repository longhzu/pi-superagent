# P0-014 结果（runId: p0-014）

## 改动
- `apps/server/src/store/store.ts`：`createAssistantPlan` 新增可选 `sourceMessageId`/`originalRequest`；同一事务中：
  - 校验来源用户消息存在、属于该会话与 actor（actor 经 session join 取得，assistant_messages 无 actor 列）、role=user；
  - 重放同一消息时返回已建计划与步骤，不新建；
  - 计划创建后同事务调用 `registerWorkItem`（origin_key 优先用持久化消息 ID，否则 planId；title 用用户原话；goal 空时回退计划标题；acceptance 为步骤标题）。
- `apps/server/src/assistant/assistant-service.ts`：Turn 携带 `userMessageId`，/plan 传 `sourceMessageId` 与 `originalRequest`（用户原话，非模型摘要）。
- 新增 `apps/server/src/store/work-item-plan.test.ts`：4 组（plan+item+首版同事务、重放不增行、跨会话/不存在消息拒绝且无部分行、无来源消息时形状不变）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| 首跑 | 1 | FAIL：goal 空回退缺失、digest 非 SHA-256、assistant_messages 无 actor 列、占位符多传一参；逐项修复 |
| 重跑 test（work-item-plan + work-items-store + store/assistant-orchestrator + src/assistant 全部） | 0 | PASS（102 通过，含既有 /plan 服务测试与编排测试） |
| typecheck --workspace @superagent/server | 0 | PASS |

证据：p0-014.log

结论：P0-014 DONE。
