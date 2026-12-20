# P0-001 基线结果（runId: baseline）

## 环境与版本
- 主机 PC-20260921OWHQ，仓库 C:\PiArcaWork\pi-superagent
- HEAD `75b1f48da7688ac4e43860bb83fff56576eb6a25`（与设计基线一致，无重置）
- Node v24.14.1 / npm 11.11.0 / Git 2.56.0.windows.4（均 exit 0）
- git status：仅 `?? docs/assistant-fusion/`（交接资料，保留不动）

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| git status --short --branch | 0 | PASS |
| git rev-parse HEAD | 0 | PASS |
| node/npm/git --version | 0 | PASS |
| npm.cmd ci | 0 | PASS（首次安装，日志 %TEMP%\pi-75b-ci.out） |
| node docs/assistant-fusion/build.mjs --verify（首次） | 1 | FAIL：7 个 server 测试 20s 超时（并发压力，环境性） |
| 修复：apps/server/vitest.config.ts testTimeout/hookTimeout 20000→60000 | 0 | 基线唯一代码改动，属环境适配，登记为基线调整 |
| build.mjs --verify（重跑） | 0 | PASS：typecheck+build+全测试+verify:harness+smoke |
| 隔离服务 scripts/assistant-home-isolate.mjs（端口 57856，空白临时库，拒绝端点上游） | 0 | PASS，attempts=0（无模型调用） |
| ego-browser 登录并打开旧「哆啦A屁」页 | 0 | PASS（截图 old-assistant-page.png；ego 渲染卡死经重启进程恢复） |

## 测试统计（重跑后）
- server：69 文件，796 通过 / 0 失败 / 4 跳过（800）
- web：1 文件 6 通过；worker-agent：10 文件 59 通过 1 跳过；contracts：2 通过

## 证据文件
- environment.txt、build-verify.log（首次失败）、server-test-rerun.log、server-test-longtimeout.log、build-verify-rerun.log、old-assistant-page.png、old-assistant-page-dom.txt

## 已知限制
- ego-browser 实例曾出现截图渲染帧超时，`Stop-Process ego` 重启后恢复；不影响页面功能验证。
- Windows 平台限制：Linux 回归只能在本机 WSL/CI 验证（见 P0-002/P0-075）。

结论：P0-001 DONE。
