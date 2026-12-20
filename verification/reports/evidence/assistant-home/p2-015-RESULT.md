# P2-015 结果（runId: p2-015）

## 改动
- `apps/server/src/assistant/repo-path.ts`（新增）：`normalizeRepoIdentity`（规范化仓库 ID = host+resolved root，非同名目录猜测）、`mapPathUnderRoot`（Windows/Linux 路径映射，先 `..` 深度检查再 containment，拒绝 UNC/设备路径/空路径/根外路径）、`sameCommit`（精确哈希，case-insensitive 不合并）、`repoIdEqualsIgnoreCase`（仅展示）。
- `apps/server/src/assistant/repo-path.test.ts`（新增）：10 测试。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/repo-path.test.ts | 0 | PASS（10 通过） |
| npm.cmd run test --workspace @superagent/server | 0 | PASS（1223 通过 / 4 跳过） |

## 验收判定
- 两套路径（Windows/Linux）均正确映射。
- 盘符大小写、中文/空格根 → 正确。
- 同名目录不同根 → 不同仓库 ID。
- UNC（\\server\share）/设备路径（\\?\）→ 拒绝。
- `..` 超越根 → path_traversal；根外绝对路径 → outside_root；空路径 → empty_path。
- 根内绝对路径 → 允许。
- commit 精确哈希比较；case-insensitive 不合并不同 commit。
- 路径无法证明在根内时拒绝所有操作。

证据：p2-015.log、p2-015-fullserver.log

结论：P2-015 DONE。
