# P2-017 结果（runId: p2-017；2026-12-20 迁移复核）

## 改动
- `docs/assistant-fusion/P2-SECURITY-LICENSE.md`（新增）：威胁审查表（开放重定向/XSS、路径穿越/链接、未授权文件读取、重放/权限提升、敏感日志、跨源/CSP、管理员 Cookie 暴露、单用户假设）+ 许可与版权归属（Arca MIT，未复制实质代码）+ 结论。
- `apps/server/src/assistant/p2-security.test.ts`（新增）：6 测试，覆盖威胁面。
- 迁移复核补齐：`apps/server/src/app.ts` 实际发送同源 CSP，`app.test.ts` 验证无内联/第三方脚本；`style-src 'self' 'unsafe-inline'` 仅用于现有 React 内联宽度样式。
- 复核主机：`WIN-BLT8F94LFFC`；历史执行主机：`PC-20260921OWHQ`。Pi 仓库没有根 `LICENSE`，现有 `THIRD-PARTY-NOTICES.md` 未被改写。

## 命令与退出码
| 命令 | 退出码 | 结果 |
|---|---|---|
| npm.cmd run typecheck --workspace @superagent/server | 0 | 通过 |
| npm.cmd run test --workspace @superagent/server -- src/assistant/p2-security.test.ts | 0 | PASS（6 通过） |
| npm.cmd run check | 0 | PASS（server 132 文件 1288 测试；web 97；worker 59 通过/1 跳过；contracts 10） |

## 验收判定
- 威胁表全部 PASS：XSS/不可信正文、路径穿越/链接、未授权读取、重放/权限提升、敏感日志、跨源/实际 CSP 响应头、Cookie 暴露、单用户假设。
- 许可归属明确：Arca MIT，未复制实质代码；真实 clipboard 格式来自公开桌面 UI 输出，独立实现解析器；跨仓库发布需 Pi 审查结论（未发布）。
- 无未解决高危项 → P2 安全与许可门 PASS。
- 不改变上游许可；管理员 Cookie 不暴露给桌面程序；路径/CSRF/注入校验不依赖单用户假设。

证据：p2-017.log、p2-017-fullserver.log、check-complete-20261220.log、P2-SECURITY-LICENSE.md

结论：P2-017 DONE。
