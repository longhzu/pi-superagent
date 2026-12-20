# P0-002 结果（runId: p0-002）

## 改动
- `.github/workflows/linux-regression.yml`：push/pull_request paths 均加入 `docs/assistant-fusion/**`；安装后步骤改为 `npm run check`（typecheck→build→test→verify:harness 依赖顺序），再运行 `node docs/assistant-fusion/smoke.mjs` 隔离自检。permissions 保持 contents:read 不变。
- `docs/assistant-fusion/02-BUILD.md`：同步失真的顺序描述（原"先 test 后 build"→已改）。

## 验证
| 检查 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| workflow 结构断言（2 个 paths 块均含 fusion、含 npm run check、含 smoke、旧顺序移除） | node -e（见 workflow-check.txt） | 0 | PASS |
| 本地运行工作流同命令（npm run check = build.mjs --verify 同路径） | node docs/assistant-fusion/build.mjs --verify（P0-001 基线重跑） | 0 | PASS |
| 隔离自检 | node docs/assistant-fusion/smoke.mjs | 0 | PASS（baseline 输出） |
| Linux 实际 CI 运行 | GitHub Actions / WSL | — | NOT_RUN：本机无 WSL 发行版（wsl -l -q exit 1），CI 触发需 push，本任务不 push；工作流命令已在本地同构验证 |

## 证据
- workflow-check.txt、smoke.log、p0-001 基线 build-verify-rerun.log

结论：P0-002 DONE（Linux 平台实跑留待 P0-075 如实记录）。
