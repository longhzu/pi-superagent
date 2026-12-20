# P2-007 结果（runId: p2-007）

## 改动
- `packages/contracts/src/annotation.ts`（新增）：`AnnotationLineRange`、`AnnotationDraft`（noteId/version/ticketId/candidate/file/lineRange/body/source/createdAt）、`AnnotationRejection` DTO；从 index 导出。
- `apps/server/src/assistant/annotation-draft.ts`（新增）：`validateAnnotationDraft`（拒绝绝对路径/穿越/缺文件/空正文/超长/反向范围/越界/密钥/命令/未知编码/缺字段）、`normaliseAnnotationDraft`（稳定 dedupKey，保留原始锚点与来源，反斜杠归一）。
- `apps/server/src/assistant/annotation-draft.test.ts`（新增）：11 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run build --workspace @superagent/contracts | 0 | 通过 |
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/annotation-draft.test.ts | 0 | PASS（11 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1170 通过 / 4 跳过） |

## 验收判定
- 正确单行/多行/增删上下文 → 接受。
- 空正文/超长正文 → 拒绝；反向范围/越界 → 拒绝；缺文件 → 拒绝。
- 绝对路径/穿越 → 拒绝；密钥/自由命令入正文 → 拒绝；未知编码（U+FFFD）→ 拒绝。
- 缺 noteId/坏版本/缺 ticket/缺 candidate → 拒绝。
- 规范化输出稳定可去重（同草案同 dedupKey；改正文/版本 → 不同）；锚点与来源保留；反斜杠归一。
- 重复 noteId 经 knownNoteIds 检测。
- 文本按不可信输入处理；不含绝对主机路径/整文件秘密/隐藏推理/自由命令。

证据：p2-007.log、p2-007-fullserver.log

结论：P2-007 DONE。
