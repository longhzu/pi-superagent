# P1-006 结果（runId: p1-006）

## 改动
- `apps/server/src/assistant/stop-preview.ts`（新增）：`buildStopPreview(store, {itemId, revision?})` 服务端计算停止预览——当前 revision 的未派发步骤（PENDING/READY 无票）与真实在途 Ticket（PREPARING/RUNNING/VERIFYING/REVIEWING）；排除已完成/取消/等待票；externalRisk 由 background_jobs 判定；confirmToken=sha256(itemId:revision:票集:步骤集)；绝不取"第一个活跃票"。
- `apps/server/src/assistant/stop-preview.test.ts`（新增）：4 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/stop-preview.test.ts | 0 | PASS（4 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1058 通过 / 4 跳过） |

## 验收判定
- 多活跃票（RUNNING+VERIFYING）均列出，不只取第一个。
- 未派发步骤列出（3 步全未派发）。
- 已完成/取消/等待票不计在途；无在途且无未派发 → canConfirm=false。
- 同一集合 confirmToken 稳定；集合变化 → 新 token。
- 未知 item → null。

证据：p1-006.log、p1-006-fullserver.log

结论：P1-006 DONE。
