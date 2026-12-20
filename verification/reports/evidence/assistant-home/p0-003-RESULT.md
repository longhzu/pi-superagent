# P0-003 结果（runId: p0-003）

## 改动
- `apps/server/src/config.ts`：新增 `assistantHomeV2: boolean`；`PI_SUPERAGENT_ASSISTANT_HOME_V2` 仅接受 `0`/`1`/未设置，默认关闭。
- `apps/server/src/app.ts`：`/api/overview` 返回 `assistantHomeV2 = config.assistantHomeV2 && features.assistant`（总开关优先）。
- `apps/web/src/api.ts`：Overview 类型加 `assistantHomeV2: boolean`。
- 测试：`apps/server/src/config.test.ts`（0/1/未设置/非法值矩阵）、`apps/server/src/app.test.ts`（默认关、=1 开、总开关关闭优先、显式 0）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/server -- src/config.test.ts src/app.test.ts | 0 | PASS（2 文件 44 通过） |
| npm.cmd run typecheck | 0 | PASS（全部 workspace） |

证据：p0-003.log、p0-003-typecheck.log

结论：P0-003 DONE。前端挂载在 P0-055 完成。
