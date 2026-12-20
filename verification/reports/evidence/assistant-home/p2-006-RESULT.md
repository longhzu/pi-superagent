# P2-006 结果（runId: p2-006）

## 改动
- `apps/server/src/assistant/review-manual-open.ts`（新增）：`buildManualOpenPlan` 生成只读审阅描述 + 可复制固定打开步骤 + 安全目录引用；含空格/中文路径仅作展示或受校验参数，不拼 shell 字符串。
- `apps/server/src/assistant/review-manual-open.test.ts`（新增）：4 测试。
- `apps/web/src/assistant/manual-open-plan.ts`（新增）：浏览器侧纯展示计划构建。
- `apps/web/src/assistant/ManualOpenPanel.tsx`（新增）：手动打开降级面板；不执行本机命令、不交管理员会话给 Arca、不显示密钥；复制按钮 + 回到证据页按钮。
- `apps/web/src/assistant/ManualOpenPanel.test.tsx`（新增）：3 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server / web | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/review-manual-open.test.ts | 0 | PASS（4 通过） |
| npm.cmd run test --workspace @superagent/web -- src/assistant/ManualOpenPanel.test.tsx | 0 | PASS（3 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1159 通过 / 4 跳过） |
| npm.cmd run test --workspace @superagent/web | 0 | PASS（62 通过） |

## 验收判定
- 能力不足仍可得到完整手动步骤（描述+步骤+目录引用）并回到 Pi 证据页。
- 含空格/中文路径只作展示或受校验参数，不拼 shell 字符串（无 shell 元字符）。
- 浏览器不直接运行本机命令（无 input/textarea 执行面）。
- 复制内容不含密钥/未授权文件。
- 未提交候选省略 tree 并提示工作区指纹。

证据：p2-006-server.log、p2-006-web.log、p2-006-fullserver.log

结论：P2-006 DONE。
