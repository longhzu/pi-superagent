# P1-020 结果（runId: p1-020）

## 改动
- `apps/server/src/assistant/notification-merge.test.ts`（新增）：5 测试，验证审批/决定不被泛化合并误吞。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/notification-merge.test.ts | 0 | PASS（5 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1129 通过 / 4 跳过） |

## 验收判定
- 两个审批 → 两条通知（不同 target/fact → 不同 key）。
- 不同收件人 → 不同通知。
- 相同事实合并幂等（单条）。
- 旧新事实并存 → 未读新事实不被吞（旧 SENT 后新仍 QUEUED）。
- key 为 sha256 hex，不含原始 target/密钥/完整业务负载。

证据：p1-020.log、p1-020-fullserver.log

结论：P1-020 DONE。
