# P0-017 结果（runId: p0-017）

## 改动
- `apps/server/src/store/store.ts`：新增 `appendWorkItemEvent`（校验 item 存在、kind 1-100、来源必填、payload ≤4000；(source_kind,source_id,kind) 唯一，重放返回既有 seq 且 duplicate=true；seq 单调）与 `listWorkItemEvents`（按 seq 稳定排序，支持 itemId/actor/kind/afterSeq/limit 过滤）。
- 新增 `apps/server/src/store/work-item-events.test.ts`：8 组（单调 seq、同源重放一次、不同来源不互吞、同来源不同 kind 共存、非法拒绝无残留、payload 结构化往返、过滤、事务回滚无假事件）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| test（work-item-events.test.ts） | 0 | PASS（8 通过） |
| typecheck --workspace @superagent/server | 0 | PASS |

说明：P0-015 的 ticket_bound 事件已用同表同唯一键写入；P0-018/019 将改用本原语。

证据：p0-017.log

结论：P0-017 DONE。
