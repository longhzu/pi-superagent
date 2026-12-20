# P2-013 结果（runId: p2-013）

## 改动
- 迁移 **v34**（`apps/server/src/store/schema.ts`）：`connector_pairs`（id/host_id/label/token_hash/revoked/created_at）+ `review_grants`（id/pair_id/project_id/item_id/ticket_id/revision/host_id/actions_json/expires_at/revoked/created_at）+ 索引。
- `apps/server/src/assistant/connector-pairing.ts`（新增）：`pairConnector`（可撤销身份，只存 token hash）、`issueReviewGrant`（短期单票授权，绑定 host/ticket/revision/到期/动作集）、`validateReviewGrant`（撤销/过期/换 host/跨项目/票/版本/动作校验）、`revokeReviewGrant`、`revokeConnectorPair`。不开放任意入站 shell/文件 RPC，无长期共享密钥，不靠 IP 代替身份。
- `apps/server/src/assistant/connector-pairing.test.ts`（新增）：9 测试。
- `work-item-schema.test.ts`：v34 为最后迁移。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/server | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/connector-pairing.test.ts | 0 | PASS（9 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1207 通过 / 4 跳过） |

## 验收判定
- 配对 → 可撤销身份（只存 hash）。
- 有效授权只能取指定描述（动作集校验）；未授权动作拒绝不泄资源。
- 过期/撤销 → 失败；撤销后重放失败；二次撤销 no-op。
- 复制到另一 host → host_mismatch。
- 跨项目/票/版本 → 各自拒绝。
- 撤销配对 → 所有授权停止验证。
- 未知 token → unknown_grant 不泄漏。
- 管理员 Cookie 不交给连接器（配对 token 独立）。

证据：p2-013.log、p2-013-fullserver.log

结论：P2-013 DONE。
