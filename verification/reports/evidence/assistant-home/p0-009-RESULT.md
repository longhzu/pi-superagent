# P0-009 结果（runId: p0-009）

## 改动
- 新增 `apps/server/src/assistant/work-item-snapshot.ts`：`createSnapshotService`，HMAC-SHA256 签发/验证绑定 actor、scope（项目/会话/role/metric/period/日期/状态/q）、业务水位、已展示序号、有效期的防篡改 token；`isStale` 按水位判定过期；默认进程内随机密钥，服务重启后旧 token 安全失效；token 不含密钥明文。
- 新增 `apps/server/src/assistant/work-item-snapshot.test.ts`：9 组（合法、篡改体、换密钥、换 actor、换项目/期间、过期不续期、水位过期、重启失效、不泄密钥）。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run test --workspace @superagent/server -- src/assistant/work-item-snapshot.test.ts | 0 | PASS（9 通过） |

证据：p0-009.log

结论：P0-009 DONE。过期判定与 P0-005 边界共用；409 映射在 P0-011 完成。
