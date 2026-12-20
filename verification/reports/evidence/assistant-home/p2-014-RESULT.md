# P2-014 结果（runId: p2-014）

## 改动
- `apps/server/src/assistant/connector-protocol.ts`（新增）：`CONNECTOR_ACTIONS`（create_review_copy/query_review_copy/open_review_window/export_annotations/submit_draft/cleanup_copy 六项）；`validateConnectorRequest` 校验授权动作集 + 参数 schema（拒绝未知动作/未授权动作/额外字段/绝对路径/穿越）；拒绝时不产生子进程。
- `apps/server/src/assistant/connector-protocol.test.ts`（新增）：6 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/connector-protocol.test.ts | 0 | PASS（6 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1213 通过 / 4 跳过） |

## 验收判定
- 每个允许动作（授权解锁时）正常。
- 注入参数/额外字段 → unexpected_param；绝对路径/穿越 → 拒绝；未知动作 → unknown_action；未授权动作 → action_not_granted。
- 拒绝时不产生子进程（纯校验，无 spawn）。
- 禁止任意 shell/绝对路径/环境变量读取/git push/merge/任意 host/跨目录删除（allowlist 外动作不执行）。
- 不执行 Arca 未在能力门验证的动作（六项固定）。

证据：p2-014.log、p2-014-fullserver.log

结论：P2-014 DONE。
