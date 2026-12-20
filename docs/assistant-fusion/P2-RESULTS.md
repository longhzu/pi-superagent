# P2 阶段结果报告

runId: `p2-018`（2026-12-20 迁移复核与补验）· 复核主机 `WIN-BLT8F94LFFC`（历史执行主机 `PC-20260921OWHQ`）· 分支 `main` · 未提交、未推送  
设计基线 Pi：`75b1f48da7688ac4e43860bb83fff56576eb6a25` · Arca 参考：`v1.4.215`

迁移来源、总体完成度与统一证据索引见 [MIGRATION-AUDIT-20261220.md](MIGRATION-AUDIT-20261220.md)。

## 1. 当前结论

P2-001–P2-018 共 **18/18 DONE**。本次不再停留在 Pi 夹具：在真实打包 Arca `v1.4.215` 桌面运行时中打开隔离候选、创建源码 diff 行批注并导出“复制所有笔记”，Pi 解析、导入、去重，再完成候选失效、反馈确认、授权撤销降级和“不把 Arca done 写成交付”的闭环。

P2-018 最终实跑为 **21 PASS / 0 FAIL / 1 NOT_RUN**，唯一 `NOT_RUN` 是 Linux 平台。这里不声称 Windows/Linux 两端都已实跑，也不声称真实连接器进程配对或真实 Arca 断网运行时操作通过。

## 2. P2-001 真实能力门

真实运行时报告 `appVersion=1.4.215`、窗口 available、runtime ready；`orca --version` 为 `1.4.215`，`agent-context --json` 为 schema 1，声明、实际、去重后的命令均为 **440**。

能力门纠正了迁移中期的一处误判：

- 440 个命令中，源码 diff 行批注 CLI 命令数为 **0**。
- `tab annotations` 只处理浏览器标签；本轮真实调用返回 `browser_no_tab`，不能当作源码批注接口。
- `docs comment`、Jira comment、Linear comment 都属于文档或 issue 评论。
- 真实可用路径是 **Arca 桌面 UI 创建源码 diff 行批注 + “复制所有笔记”导出**。本轮在 `src/b.txt:2` 创建并持久化真实批注，复制文本解析为 1 条 note；重复导入只保留 1 行。
- `file diff` 与打开到指定行可用；真实桌面 screenshot、worktree note JSON 和 copied-note SHA-256 互相印证。
- 真实 Arca 的断网运行时操作与真实连接器进程配对仍为 `NOT_RUN`；Pi 的离线状态模型与授权撤销后的手动降级已作为独立检查通过。

证据：[p2-001-RESULT.md](../../verification/reports/evidence/assistant-home/p2-001-RESULT.md)、[真实状态](../../verification/reports/evidence/assistant-home/p2-018-real-arca-status.json)、[命令边界](../../verification/reports/evidence/assistant-home/p2-018-real-arca-annotation-command-boundary.json)、[真实桌面批注](../../verification/reports/evidence/assistant-home/p2-018-real-arca-full-diff-line-note.jpg)、[复制文本](../../verification/reports/evidence/assistant-home/p2-018-real-arca-copied-note.txt)。

## 3. P2-018 实跑

命令：`node scripts/assistant-arca-review-acceptance.mjs`  
退出码：`0`  
汇总：**21 PASS / 0 FAIL / 1 NOT_RUN**

完整日志与结果：

- [p2-018-real-windows-20261220.log](../../verification/reports/evidence/assistant-home/p2-018-real-windows-20261220.log)
- [p2-018-real-windows-result.json](../../verification/reports/evidence/assistant-home/p2-018-real-windows-result.json)
- [p2-018-RESULT.md](../../verification/reports/evidence/assistant-home/p2-018-RESULT.md)

`p2-018-migration-v38-20261220.log` 与 `p2-018.log` 是补齐前的历史隔离日志，保留作审计轨迹；最终结论以本次 `p2-018-real-windows-*` 日志和 JSON 为准。

本轮真实主链路：

1. 真实 Arca `v1.4.215` 窗口打开隔离候选，`file diff` 与 open-line 定位到 `src/b.txt:2`。
2. 在真实桌面 UI 创建批注 `P2-018 acceptance: clarify the added line.`，持久化并由 worktree 查询读回。
3. “复制所有笔记”输出为纯文本；SHA-256 `91dfa6cba03a6282eba840c4d720ffdee194609c09a3cafba9e855a8d46daf19` 固定，新增解析器得到稳定 id `arca-clipboard-fbae4b79ac21`。
4. 临时 Pi Store 首次导入成功，重复同步返回 duplicate，行数保持 1。
5. 隔离审阅副本的 commit、已提交 diff、staged/unstaged/untracked 候选和 Windows CRLF 语义均核对通过。
6. 用户确认前恰好 1 份 input，确认后恰好 2 份；重放不新增。候选变化使旧批注与旧会话 stale，重定位后仍要求重验。
7. Pi 离线状态保留未同步 note；授权签发后可撤销，重放被拒，并回退到 Pi 的 4 步手动打开路径。
8. 审阅循环前后 Ticket 均为 `DRAFT`；Arca 的 done 不成为 Pi 交付事实。
9. Linux 为主机平台限制，明确记为 `NOT_RUN`。

## 4. 本轮暴露并修复的缺陷

- **真实 Arca 原始剪贴板不能导入**：新增纯浏览器安全解析器 `packages/contracts/src/annotation-clipboard.ts`，支持真实文本、多行范围和转义拒绝；合同测试 3/3 通过。`ReviewFeedbackPanel` 已接入，组件测试 23/23 通过。
- **服务端导出泄漏进浏览器构建**：contracts 根入口把 `node:crypto` 带入 Web 包，导致生产 Vite 构建失败。新增 `@superagent/contracts/annotation-clipboard` 子路径导出后，`npm run check` 与 `build.mjs --p0` 均重新通过。
- **Windows CRLF 误报**：审阅 Git 调用保留正常系统/用户换行配置，同时隔离继承的控制变量；干净文件不再因 `core.autocrlf=true` 被误列为修改。
- **未提交候选与 v38**：候选指纹包含 HEAD、tree、index/status、tracked diff 和未跟踪文件；同一候选幂等，变化后旧会话在批注导入、重定位、草稿保存、反馈提交前原子拒绝。

证据：[annotation-clipboard-20261220.log](../../verification/reports/evidence/assistant-home/annotation-clipboard-20261220.log)、[web-review-feedback-20261220.log](../../verification/reports/evidence/assistant-home/web-review-feedback-20261220.log)。

## 5. P2-001–P2-018 逐卡判定

| 任务 | 判定 | 行为与证据 |
|---|---|---|
| P2-001 | DONE | 真实 `v1.4.215`、440 命令和桌面 UI 批注路径；源码行批注 CLI 不存在；[结果卡](../../verification/reports/evidence/assistant-home/p2-001-RESULT.md) |
| P2-002 | DONE | 审阅描述与提交/树/未提交候选校验；[证据](../../verification/reports/evidence/assistant-home/p2-002-RESULT.md) |
| P2-003 | DONE | v31 审阅会话映射、幂等与 stale 语义；v38 固化未提交候选；[证据](../../verification/reports/evidence/assistant-home/p2-003-RESULT.md) |
| P2-004 | DONE | 隔离审阅副本、commit/tree/哈希与清理安全；[证据](../../verification/reports/evidence/assistant-home/p2-004-RESULT.md) |
| P2-005 | DONE | 已提交与 staged/unstaged/untracked 完整 diff；[证据](../../verification/reports/evidence/assistant-home/p2-005-RESULT.md) |
| P2-006 | DONE | 安全手动打开计划；[证据](../../verification/reports/evidence/assistant-home/p2-006-RESULT.md) |
| P2-007 | DONE | 批注草案、真实 clipboard 文本格式与拒绝向量；[证据](../../verification/reports/evidence/assistant-home/p2-007-RESULT.md) |
| P2-008 | DONE | v32 幂等导入、v37 会话绑定、v38 事务内候选当前性复查；[证据](../../verification/reports/evidence/assistant-home/p2-008-RESULT.md) |
| P2-009 | DONE | 陈旧批注识别与显式重定位；[证据](../../verification/reports/evidence/assistant-home/p2-009-RESULT.md) |
| P2-010 | DONE | v33 待确认反馈草稿，确认前零 input；[证据](../../verification/reports/evidence/assistant-home/p2-010-RESULT.md) |
| P2-011 | DONE | 用户确认后恰好一份工单 input，重放幂等；[证据](../../verification/reports/evidence/assistant-home/p2-011-RESULT.md) |
| P2-012 | DONE | 批注、确认与返工审计时间线；[证据](../../verification/reports/evidence/assistant-home/p2-012-RESULT.md) |
| P2-013 | DONE | v34 配对与短期单票授权、v35 bearer token hash 加固；[证据](../../verification/reports/evidence/assistant-home/p2-013-RESULT.md) |
| P2-014 | DONE | 连接器动作白名单与注入拒绝；[证据](../../verification/reports/evidence/assistant-home/p2-014-RESULT.md) |
| P2-015 | DONE | 跨平台路径映射、仓库身份与 containment；[证据](../../verification/reports/evidence/assistant-home/p2-015-RESULT.md) |
| P2-016 | DONE | 离线草稿保留、幂等重连与安全清理；[证据](../../verification/reports/evidence/assistant-home/p2-016-RESULT.md) |
| P2-017 | DONE | 威胁审查、实际 CSP、安全测试与许可归属门；[安全与许可](P2-SECURITY-LICENSE.md) |
| P2-018 | DONE | Windows 真实 Arca 核心闭环 **21 PASS / 0 FAIL / 1 NOT_RUN**；Linux 未实跑；[结果卡](../../verification/reports/evidence/assistant-home/p2-018-RESULT.md) |

## 6. 最终验证

| 命令 | 退出码 | 结果 | 证据 |
|---|---:|---|---|
| `npm.cmd run check` | 0 | typecheck/build/harness PASS；server 132 文件 1288 测试；web 10 文件 97 测试；worker-agent 59 通过/1 跳过；contracts 10 通过 | [check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log) |
| `node docs/assistant-fusion/build.mjs --p0` | 0 | 完整构建、测试、harness 与 P0 smoke PASS | [final-build-p0-complete-20261220.log](../../verification/reports/evidence/assistant-home/final-build-p0-complete-20261220.log) |
| `node scripts/assistant-arca-review-acceptance.mjs` | 0 | 21 PASS / 0 FAIL / 1 NOT_RUN | [p2-018-real-windows-20261220.log](../../verification/reports/evidence/assistant-home/p2-018-real-windows-20261220.log) |
| annotation clipboard 合同测试 | 0 | 3/3 通过 | [annotation-clipboard-20261220.log](../../verification/reports/evidence/assistant-home/annotation-clipboard-20261220.log) |
| ReviewFeedbackPanel 组件测试 | 0 | 23/23 通过 | [web-review-feedback-20261220.log](../../verification/reports/evidence/assistant-home/web-review-feedback-20261220.log) |

## 7. 迁移编号

[schema.ts](../../apps/server/src/store/schema.ts) 最新版本为 **v38**。P2 的增量迁移是 **v31、v32、v33、v34、v35、v37、v38**：审阅会话、批注导入、反馈草稿、连接器配对与授权、token hash、会话绑定、未提交候选冻结与失效保护。P0 仍是 v25；P1 是 v26–v30、v36。迁移只追加，不改写较早版本。

## 8. 安全与许可门

[P2-SECURITY-LICENSE.md](P2-SECURITY-LICENSE.md) 的自动化威胁矩阵为 PASS：不可信文本/XSS、路径穿越/链接逃逸、未授权读取、重放/权限提升、敏感日志、CSRF、实际 CSP 与密钥隔离都有对应测试。服务端实际发送同源 CSP，只对既有内联宽度样式保留 `style-src 'unsafe-inline'`。

Pi 仓库没有根 `LICENSE`，保留现有 `THIRD-PARTY-NOTICES.md`。Arca 上游为 MIT；本轮未复制 Arca 实质代码，仅依据公开命令输出、真实 UI 复制文本格式和界面行为实现互操作解析器。安全门结论不替代真实 Arca 外部运行时的安全认证。

## 9. 未运行与已知边界

| 项 | 判定 | 说明 |
|---|---|---|
| Linux 平台 | NOT_RUN | 当前 Windows 主机没有可用 WSL/Docker/VM；任务禁止 push 触发 CI |
| 真实 Arca 连接器进程配对与传输 | NOT_RUN | 配对、授权、撤销和协议已有模块测试；实际验收采用桌面 UI + “复制所有笔记” |
| 真实 Arca 断网运行时操作 | NOT_RUN | 已验证 Pi 离线状态模型和撤销授权后的手动降级，未声称完成 Arca 进程级断网操作 |
| 真实付费模型、外部 Worker、邮件/webhook | NOT_RUN | 不属于 P2 审阅闭环前置；本轮未调用 |
| 自动源码行批注 CLI | 不支持 | 440 个真实命令中没有该类命令；不把 `tab annotations` 或文档评论当成源码行批注 |

因此，P2 任务卡全部 DONE 表示实现与受支持的 Windows 闭环已经完成并可复验；Linux、真实连接器进程和真实 Arca 断网运行时仍是明确的外部 `NOT_RUN`。

## 10. 回退步骤

关闭 `PI_SUPERAGENT_ASSISTANT_HOME_V2` 展示开关后，旧首页/旧 API 保留，新账本继续写入；不要用旧备份覆盖已迁移的新记录。v24→v38、`VACUUM INTO` 备份、SHA-256、`integrity_check=ok`、`foreign_key_check=clean`、重启和开关回退见 [p0-076-RESULT.md](../../verification/reports/evidence/assistant-home/p0-076-RESULT.md) 与 [p0-076-migration-v38-20261220.log](../../verification/reports/evidence/assistant-home/p0-076-migration-v38-20261220.log)。

## 11. 证据索引

- 能力门：[p2-001-RESULT.md](../../verification/reports/evidence/assistant-home/p2-001-RESULT.md)、真实状态/命令/批注文件位于 `verification/reports/evidence/assistant-home/p2-018-real-*`。
- Windows 闭环：[p2-018-RESULT.md](../../verification/reports/evidence/assistant-home/p2-018-RESULT.md)、[日志](../../verification/reports/evidence/assistant-home/p2-018-real-windows-20261220.log)、[JSON](../../verification/reports/evidence/assistant-home/p2-018-real-windows-result.json)。
- 真实 UI：[桌面行批注截图](../../verification/reports/evidence/assistant-home/p2-018-real-arca-full-diff-line-note.jpg)、[复制文本](../../verification/reports/evidence/assistant-home/p2-018-real-arca-copied-note.txt)。
- 全量验证：[check-complete-20261220.log](../../verification/reports/evidence/assistant-home/check-complete-20261220.log)、[final-build-p0-complete-20261220.log](../../verification/reports/evidence/assistant-home/final-build-p0-complete-20261220.log)。
- 专项测试：[annotation-clipboard-20261220.log](../../verification/reports/evidence/assistant-home/annotation-clipboard-20261220.log)、[web-review-feedback-20261220.log](../../verification/reports/evidence/assistant-home/web-review-feedback-20261220.log)。
- 安全与许可：[P2-SECURITY-LICENSE.md](P2-SECURITY-LICENSE.md)。
- 脚本入口：[assistant-arca-review-acceptance.mjs](../../scripts/assistant-arca-review-acceptance.mjs)。

任务状态见 [03-ATOMIC-TASKS.md](03-ATOMIC-TASKS.md)。
