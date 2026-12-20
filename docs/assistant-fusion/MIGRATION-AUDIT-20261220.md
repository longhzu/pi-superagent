# 迁移与复核结论（2026-12-20）

## 1. 来源、目标与总判定

- 历史执行主机：`PC-20260921OWHQ`，原工作区 `C:\PiArcaWork\pi-superagent`。
- 本次迁移与复核主机：`WIN-BLT8F94LFFC`，本地仓库 `pi-superagent`。
- 设计基线与本机 HEAD：`75b1f48da7688ac4e43860bb83fff56576eb6a25`；迁移内容全部位于未提交工作树，未 commit、未 push、未部署、未合并，也未连接生产数据库。
- 来源方最初声称“116/116 DONE”，迁移中期重新实跑后曾如实停在 114/116。补齐 P1-021 与 P2-018 后，当前结论是 **116/116 任务卡 DONE**。

| 阶段 | 状态 | 最终说明 |
|---|---|---|
| P0 助理首页融合 | 77/77 DONE | Pi 原助理界面、只读账本与查询、浏览器/API 验收和回退演练通过 |
| P1 操作可靠性 | 21/21 DONE | 真实 Chromium、真实 HTTP、可控 Worker 管道完成 25/25；8 张页面截图与网络日志可复验 |
| P2 桌面审阅 | 18/18 DONE | 真实 Arca `v1.4.215` Windows 核心闭环 **21 PASS / 0 FAIL / 1 NOT_RUN**；Linux 未实跑 |

`DONE` 只表示对应任务卡定义的功能、受支持路径和本机验收已经完成。所有未运行的平台或外部环境仍在结果中保留 `NOT_RUN`，不能据此写成“所有平台与外部环境全部通过”。

## 2. 本轮补齐的两张任务卡

### P1-021

- 脚本：`scripts/assistant-reliability-acceptance.mjs`。
- 使用隔离服务、真实 Chromium、真实 HTTP、可控 Worker、临时 SQLite 和注入通知适配器，**25/25 PASS，exit 0**。
- 覆盖歧义澄清、停止确认过期重绑、多票部分停止、显式重试、崩溃回执、重启幂等、审批不吞、通知 outbox、整体验收、候选失效统计回减、重新验证及数据库完整性。
- 8 张截图、25 项 JSON 和逐请求网络日志位于 `verification/reports/evidence/assistant-home/p1-021/`。
- 真实邮件/webhook/外部 Worker/付费模型未启用；Linux 为 `NOT_RUN`。

证据：[P1 结果](../../docs/assistant-fusion/P1-RESULTS.md)、[P1-021 结果卡](../../verification/reports/evidence/assistant-home/p1-021-RESULT.md)、[日志](../../verification/reports/evidence/assistant-home/p1-021-reliability-20261220.log)。

### P2-018 与 P2-001 能力门

- 使用真实打包 Arca `v1.4.215`、真实桌面窗口、隔离 profile、临时审阅副本、临时 Git 仓库和临时 Pi Store。
- 真实 `agent-context --json` 为 schema 1，440/440 命令可用；源码 diff 行批注 CLI 命令为 **0**。
- `tab annotations` 只处理浏览器标签，`docs/Jira/Linear comment` 只处理文档或 issue；后续没有把三者伪装成源码批注。
- 真实路径由 Arca 桌面 UI 创建批注，再用“复制所有笔记”导出。本轮在 `src/b.txt:2` 创建真实批注，复制文本 SHA-256 为 `91dfa6cba03a6282eba840c4d720ffdee194609c09a3cafba9e855a8d46daf19`。
- 新解析器导入该原文，重复同步返回 duplicate，数据库保持一行；随后完成 stale、确认回流、Pi 离线状态、授权撤销降级和“Arca done 不写 Pi 交付”。
- 最终 **21 PASS / 0 FAIL / 1 NOT_RUN**，唯一 `NOT_RUN` 是 Linux。

证据：[P2 结果](../../docs/assistant-fusion/P2-RESULTS.md)、[P2-018 结果卡](../../verification/reports/evidence/assistant-home/p2-018-RESULT.md)、[P2-001 结果卡](../../verification/reports/evidence/assistant-home/p2-001-RESULT.md)、[真实桌面批注](../../verification/reports/evidence/assistant-home/p2-018-real-arca-full-diff-line-note.jpg)、[真实日志](../../verification/reports/evidence/assistant-home/p2-018-real-windows-20261220.log)。

迁移中期的 `p2-018-migration-v38-20261220.log` 与 `p2-018.log` 继续保留作审计轨迹，不能作为最终状态；最终结果只采用 `p2-018-real-windows-*` 证据。

## 3. 本轮发现并修复的真实缺陷

- **真实 Arca 剪贴板格式**：旧 Web 导入只接受 JSON 形状，无法导入真实“复制所有笔记”文本。新增 `packages/contracts/src/annotation-clipboard.ts`，支持真实格式与拒绝向量；合同测试 3/3、Web 组件测试 23/23 通过。
- **浏览器构建泄漏服务端模块**：contracts 根入口的 `canonical` 代码被 Vite 带入 `node:crypto`，导致生产浏览器构建失败。新增 `@superagent/contracts/annotation-clipboard` 纯浏览器安全子路径导出后，生产 Vite 构建与全量检查恢复通过。
- **Windows CRLF 误报**：审阅 diff 保留正常系统/用户 Git 换行配置，同时清理继承控制变量；干净文件不再因 `core.autocrlf=true` 被误报为修改。
- **未提交候选与 v38**：冻结 HEAD、base tree、工作区指纹和文件清单；候选变化会原子拒绝旧批注、草稿与确认，避免把新内容套到旧审阅上。
- **生产 HTTP 安全覆盖**：验证 CSRF/Origin、CSP、未提交候选和持久化任务状态，避免仅由纯函数测试替代真实 HTTP。

## 4. 最终验证

| 命令 | 退出码 | 最终结果 | 证据 |
|---|---:|---|---|
| `npm.cmd run check` | 0 | typecheck/build/test/harness PASS；server 132 文件 1288 测试；web 10 文件 97 测试；worker-agent 59 通过/1 跳过；contracts 10 通过 | [check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log) |
| `node docs/assistant-fusion/build.mjs --p0` | 0 | 完整构建、测试、harness、P0 smoke PASS | [final-build-p0-complete-20261220.log](../../verification/reports/evidence/assistant-home/final-build-p0-complete-20261220.log) |
| `node scripts/assistant-reliability-acceptance.mjs` | 0 | 25/25 PASS | [p1-021-reliability-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-reliability-20261220.log) |
| `node scripts/assistant-home-p1-e2e.mjs` | 0 | 9/9 链路 PASS | [p1-021-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p1-021-migration-v38-20261220.log) |
| `node scripts/assistant-arca-review-acceptance.mjs` | 0 | 21 PASS / 0 FAIL / 1 NOT_RUN | [p2-018-real-windows-20261220.log](../../verification/reports/evidence/assistant-home/p2-018-real-windows-20261220.log) |
| `node scripts/assistant-home-rollback-rehearsal.mjs` | 0 | v24→v38 迁移、备份、完整性/外键、重启与开关回退通过 | [p0-076-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-076-migration-v38-20261220.log) |
| `node scripts/assistant-home-api-acceptance.mjs` | 0 | 7/7 场景 PASS | [p0-068-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-068-migration-v38-20261220.log) |
| annotation clipboard 专项测试 | 0 | 3/3 PASS | [annotation-clipboard-20261220.log](../../verification/reports/evidence/assistant-home/annotation-clipboard-20261220.log) |
| ReviewFeedbackPanel 专项测试 | 0 | 23/23 PASS | [web-review-feedback-20261220.log](../../verification/reports/evidence/assistant-home/web-review-feedback-20261220.log) |

## 5. 已核实的完成状态与未运行项

**116/116 任务卡 DONE**：P0 77 + P1 21 + P2 18。两张本轮缺口任务均已有真实运行证据，旧 `DOING/BLOCKED` 结论已替换。

仍须按外部条件保留的 `NOT_RUN`：

- Linux 平台实跑：当前 Windows 主机无 WSL/Docker/VM，且任务禁止 push 触发 CI。
- 真实 Arca 连接器进程配对/传输：配对、授权和撤销已有模块测试；实际交付路径采用桌面 UI + “复制所有笔记”。
- 真实 Arca 断网运行时操作：已验证 Pi 离线状态和撤销后的手动降级，未声称完成 Arca 进程级断网操作。
- 真实邮件/webhook/外部 Worker、付费模型工程联调：本轮用可控 Worker 与注入适配器，未发送真实消息或调用付费模型。
- 自动源码行批注 CLI：真实 `v1.4.215` 的 440 个命令中不存在，不是可补跑项；受支持路径是桌面 UI + 复制批注。

## 6. 工作区与发布边界

- 所有改动保持未提交；本机 HEAD 未改变。
- 未 push、未部署、未合并、未创建 PR、未连接生产数据库。
- 真实 Arca 验收使用隔离临时 profile 与临时工作树，不修改用户项目仓库；没有复制 Arca 实质源码。
- 回退先关闭 `PI_SUPERAGENT_ASSISTANT_HOME_V2`，保留旧首页、旧 API 和原助理会话；v38 账本继续追加，不用旧备份覆盖新记录。

最终状态以 [README.md](README.md)、[03-ATOMIC-TASKS.md](03-ATOMIC-TASKS.md)、[P1-RESULTS.md](P1-RESULTS.md) 和 [P2-RESULTS.md](P2-RESULTS.md) 为准。
