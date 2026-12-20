# P2 安全与许可门（P2-017）

runId: p2-017（2026-12-20 迁移复核） · 复核主机 WIN-BLT8F94LFFC（历史执行主机 PC-20260921OWHQ） · 基线 Pi 75b1f48 / Arca v1.4.215（5324b86）

## 1. 威胁审查表

| 威胁面 | 缓解 | 验证 | 判定 |
|--- |---|---|---|
| 开放重定向 / XSS | 审阅描述与批注正文按不可信文本渲染（React 文本节点，非 raw HTML）；评论/批注正文不含可执行命令 | p2-security.test.ts「review description refuses …」「annotation body is untrusted」 | PASS |
| 路径穿越 / 链接逃逸 | `mapPathUnderRoot` 先 `..` 深度检查再 containment；拒绝 UNC/设备路径/根外绝对路径；`createReviewCopy` 拒绝路径重叠与符号链接逃逸 | p2-security.test.ts「path mapping refuses …」；repo-path.test.ts；review-copy.test.ts | PASS |
| 未授权文件读取 | 连接器协议仅允许登记动作；参数 schema 拒绝绝对路径与额外字段；授权绑定 host/ticket/revision/到期/动作集 | p2-security.test.ts「connector protocol refuses …」；connector-protocol.test.ts | PASS |
| 重放 / 权限提升 | 反馈确认 dedup key 绑定 item+candidate+notes+actor；停止确认绑定 revision+票集+token；重放幂等；过期/撤销拒绝 | p2-security.test.ts「replayed confirmation does not escalate」；feedback-submit.test.ts；stop-confirmation.test.ts | PASS |
| 敏感日志 | 审计时间线不存凭据/整段源码/日志；配对只存 token hash；消息体无密钥形状值 | p2-security.test.ts「audit timeline stores no credential」；notification-outbox.test.ts | PASS |
| 跨源 / CSP | 服务端在所有响应发送同源 CSP：`default-src 'self'`、`script-src 'self'`、`object-src 'none'`、`base-uri 'none'`、`frame-ancestors 'none'`，字体/连接/表单限制在 self，图片额外允许 `data:`；`style-src 'self' 'unsafe-inline'` 仅服务现有 React 内联宽度样式，不放开内联或第三方脚本。写操作仍经 CSRF + Origin/Host 校验（read-cursor/stop/feedback-draft 无 CSRF 403）；GET 不携带写头 | app.test.ts；assistant-home-api.test.ts；api.test.ts | PASS |
| 管理员 Cookie 暴露 | 配对 token 独立于管理员会话；连接器不持有 Cookie | connector-pairing.test.ts | PASS |
| 单用户假设取消校验 | 路径/CSRF/注入校验不依赖单用户假设；范围解析 fail closed | work-item-scope；api 安全矩阵 | PASS |

## 2. 许可与版权归属

- Pi SuperAgent：仓库没有根 `LICENSE` 文件；保留并核对现有 [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)，未改变既有许可或第三方归属。
- Arca v1.4.215：上游 MIT（package.json homepage stablyai/orca）。P2 使用真实 CLI、桌面窗口和“复制所有笔记”的公开输出做互操作探测；**未复制 Arca 实质代码**入 Pi。Pi 的 clipboard 解析器按观察到的文本格式独立实现，若后续复制桌面侧代码，仍须保留其 MIT 版权文本。
- 跨仓库发布：P2 连接器/审阅契约位于 Pi 仓库，发布需取得 Pi 审查结论；本阶段未发布到 npm。

## 3. 自动化安全测试

`apps/server/src/assistant/p2-security.test.ts`（6 测试，PASS）覆盖上表威胁面。
配套：`app.test.ts` 验证实际 CSP 响应头；`assistant-home-api.test.ts` 验证生产 HTTP 的 CSRF/Origin/未提交候选边界；`connector-protocol.test.ts`、`repo-path.test.ts`、`review-copy.test.ts`、`connector-pairing.test.ts`、`feedback-submit.test.ts`、`stop-confirmation.test.ts` 覆盖其余边界。

## 4. 结论

任一高危未解决则 P2 不得发布。当前威胁表全部 PASS，无未解决高危项；CSP 已由真实响应头与回归测试验证；许可归属明确（未复制 Arca 实质代码，Pi 现有许可文件未被改写）。**P2 安全与许可门 PASS。**

证据：p2-017.log、p2-017-fullserver.log、[check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log)、[真实 Arca 复制文本](../../verification/reports/evidence/assistant-home/p2-018-real-arca-copied-note.txt)
