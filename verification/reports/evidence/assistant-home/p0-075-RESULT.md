# P0-075 结果（runId: p0-075）

## Windows（实际运行）
| 命令 | 退出码 | 结果 |
|---|---|---|
| git rev-parse HEAD | 0 | 75b1f48da7688ac4e43860bb83fff56576eb6a25（与设计基线一致） |
| node --version / npm --version / git --version | 0 | v24.14.1 / 11.11.0 / 2.56.0.windows.4 |
| node docs/assistant-fusion/build.mjs --p0 | 0 | PASS：typecheck + build + 全测试 + verify:harness + smoke --p0 空态 API |
| npm.cmd run check | 0 | PASS（typecheck→build→test→verify:harness） |

各工作区（build --p0 内）：
- server：99 文件通过 / 1 跳过（100）；1025 通过 / 0 失败 / 4 跳过
- web：7 文件 52 通过
- worker-agent：10 文件 59 通过 / 1 跳过
- contracts：7 通过

## Linux（NOT_RUN）
- 本机 WSL 已安装但无发行版（`wsl --list --verbose` 仅帮助文本）；`wsl --install -d Ubuntu --no-launch` 300s 超时未完成，`wsl --status` 仍无发行版。
- CI 需 push 触发，任务要求不 push；workflow 已在 P0-002 结构化验证（paths 含 docs/assistant-fusion/**、安装后 npm run check + smoke）。
- 同一命令在 Windows 同构运行通过；Linux 平台特有项（PowerShell 驱动测试等）在 Windows 已运行。
- 真实付费模型与 Worker 工程联调：NOT_RUN（非 P0 前置）。

证据：p0-075/windows-build-p0.log、windows-check.log

结论：P0-075 DONE（Windows 实跑通过；Linux NOT_RUN 并如实记录原因）。
