# P2-001 结果（runId: p2-001，2026-12-20 能力门复核）

- 复核主机：`WIN-BLT8F94LFFC`。
- 目标版本：Arca `v1.4.215`，CLI 发布名仍为 `orca`。
- 结论：**P2-001 DONE**。能力门已经把真实支持路径和命令面缺口分开：源码 diff 行批注可由桌面 UI 创建并复制回流，但没有对应的源码行批注 CLI。

## 真实运行时

- 打包运行时报告 `app.running=true`、`desktopWindowStatus=available`、`runtime.state=ready`、`appVersion=1.4.215`，桌面窗口可实际打开。
- `orca --version` 返回 `1.4.215`。
- `agent-context --json` 为 schema 1；声明 440 个命令，实际展开 440 个，去重后 440 个，没有缺失命令。
- `file diff` 与打开文件/行命令可用；真实候选 `src/b.txt` 第 2 行可在 Arca 中打开并聚焦。
- `worktree diff comment` 可读取真实桌面 UI 持久化的批注，文件、行号、正文、side 和 worktree identity 均一致。

## 能力门边界

| 能力 | 判定 | 证据与解释 |
|---|---|---|
| 版本、命令 schema、运行时 | PASS | `1.4.215`；440/440 命令；桌面运行时 ready |
| 审阅副本、文件 diff、打开到指定行 | PASS | 真实 worktree identity 与候选可用，`src/b.txt:2` 已打开并聚焦 |
| 源码 diff 行批注的 CLI | **不支持** | 在 440 个命令中筛查，源码行批注 CLI 命令数为 0 |
| `tab annotations` | PASS（边界） | 它只读取浏览器标签批注；无浏览器标签时返回 `browser_no_tab`，不能当作源码行批注 |
| `docs comment`、Jira/Linear comment | PASS（边界） | 分别属于文档或 issue 评论，不是源码 diff 行批注 |
| 真实源码行批注路径 | PASS | 桌面 UI 在 `src/b.txt:2` 创建批注，再使用“复制所有笔记”导出；复制文本由 Pi 导入并生成稳定去重 id |
| 离线运行时行为 | NOT_RUN | 本轮没有中断真实 Arca 运行时网络后再操作；离线状态模型与授权撤销后的手动降级在 P2-018 验证 |
| 真实连接器进程配对 | NOT_RUN | 协议、配对和撤销由模块测试覆盖；未启动真实 Arca 连接器进程完成端到端传输 |

真实桌面批注正文为：

`P2-018 acceptance: clarify the added line.`

“复制所有笔记”文本位于 [p2-018-real-arca-copied-note.txt](p2-018-real-arca-copied-note.txt)，SHA-256 为 `91dfa6cba03a6282eba840c4d720ffdee194609c09a3cafba9e855a8d46daf19`；原始桌面批注由 [worktree note JSON](p2-018-real-arca-worktree-note.json) 和 [桌面截图](p2-018-real-arca-full-diff-line-note.jpg) 互证。

## 证据

- [p2-018-real-arca-status.json](p2-018-real-arca-status.json)
- [p2-018-real-arca-agent-context.json](p2-018-real-arca-agent-context.json)
- [p2-018-real-arca-annotation-command-boundary.json](p2-018-real-arca-annotation-command-boundary.json)
- [p2-018-real-arca-worktree-note.json](p2-018-real-arca-worktree-note.json)
- [p2-018-real-arca-tab-annotations.json](p2-018-real-arca-tab-annotations.json)
- [p2-018-real-arca-file-diff.json](p2-018-real-arca-file-diff.json)
- [p2-018-real-arca-file-open-line.json](p2-018-real-arca-file-open-line.json)

结论：P2-001 依据真实 `v1.4.215` 运行时完成能力门。后续自动集成采用“桌面 UI 创建批注 + ‘复制所有笔记’回流”，不宣称存在源码行批注 CLI。
