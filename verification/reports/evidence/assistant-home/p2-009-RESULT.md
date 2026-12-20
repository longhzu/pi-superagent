# P2-009 结果（runId: p2-009）

## 改动
- `apps/server/src/assistant/annotation-relocate.ts`（新增）：`checkAnnotationAnchor` 候选文件/行内容或 tree 变化后把旧批注标为 current/stale/unlocatable；只有在新差异上可证明同一上下文（精确单一匹配）才给出新位置；多候选保持 unlocatable 请用户重新批注；原锚点不变，仅显式重定位产生新位置。
- `apps/server/src/assistant/annotation-relocate.test.ts`（新增）：7 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/annotation-relocate.test.ts | 0 | PASS（7 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1184 通过 / 4 跳过） |

## 验收判定
- 提交前进/上下文保留移动 → stale + 可证明新位置（content_shifted）。
- 整段删除 → unlocatable（context_lost）。
- 二进制/缺文件 → unlocatable（file_binary_or_missing）。
- 多候选 → multipleCandidates=true，不自动套用（relocatedLineStart=null）。
- 原锚点不静默改变；仅显式重定位报告新位置。
- stale 批注不发给工单输入（状态隔离，P2-011 消费）。

证据：p2-009.log、p2-009-fullserver.log

结论：P2-009 DONE。
