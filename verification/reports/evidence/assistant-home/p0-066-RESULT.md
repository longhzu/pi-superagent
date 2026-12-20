# P0-066 结果（runId: p0-066）

## 改动
- `apps/web/src/App.tsx`：导出 `AssistantPage` 供测试；既有条件挂载逻辑（P0-055）。
- 新增 `apps/web/src/AssistantPage.test.ts`：3 组——总开关关显示旧单行页且无聊天框；home v2 关保留旧汇报+会话列表+输入框+计划区；home v2 开原地挂载新首页且对话骨架保留。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/web | 0 | PASS（52 通过） |
| typecheck --workspace @superagent/web | 0 | PASS |

服务端 fail-closed（总开关关→403、v2 关→404、旧 brief/stats 形状）已在 P0-044–048/051 验证。1→0→1 网络/DOM 录屏在 P0-074 批次采集。

## 全量集成验证
| 命令 | 退出码 | 结果 |
|---|---|---|
| node docs/assistant-fusion/build.mjs --p0 | 0 | PASS：server 1025/1029（4 跳过）、web 52、worker-agent 59/60（1 跳过）、contracts 7；smoke --p0 空态 API 通过 |

注：全量首跑曾复现 DPAPI 环境失败（deployment-drivers 1 例）；重启 vaultsvc/cryptsvc 后恢复并重跑通过。

结论：P0-066 DONE（浏览器录屏确认待 P0-074）。UI 批次（P0-052–066）全部完成。
