# P2-018 结果（runId: p2-018，2026-12-20 真实 Arca 验收）

- 复核主机：`WIN-BLT8F94LFFC`；设计基线 `75b1f48da7688ac4e43860bb83fff56576eb6a25`。
- 运行时：真实打包 Arca `v1.4.215`，桌面窗口 available，runtime ready；隔离 profile、临时 Git 仓库、临时审阅副本和临时 Pi Store。
- 结论：**P2-018 DONE（Windows 核心闭环）**。最终 **21 PASS / 0 FAIL / 1 NOT_RUN**，唯一 `NOT_RUN` 是 Linux。

## 命令与结果

```text
node scripts/assistant-arca-review-acceptance.mjs
exit 0
21 PASS / 0 FAIL / 1 NOT_RUN
```

完整证据：

- [p2-018-real-windows-20261220.log](p2-018-real-windows-20261220.log)
- [p2-018-real-windows-result.json](p2-018-real-windows-result.json)
- [真实 Arca 桌面批注截图](p2-018-real-arca-full-diff-line-note.jpg)
- [真实“复制所有笔记”文本](p2-018-real-arca-copied-note.txt)
- [真实 Arca 状态](p2-018-real-arca-status.json)
- [真实 command boundary](p2-018-real-arca-annotation-command-boundary.json)

`p2-018-migration-v38-20261220.log` 是补齐前的历史隔离日志，保留作审计轨迹，不再代表最终状态；本卡的最终状态以 2026-12-20 的真实 Windows Arca 日志和结果 JSON 为准。

## 逐项判定

| 检查 | 判定 | 本次观测 |
|---|---|---|
| `arca-cli-version` | PASS | `1.4.215` |
| `arca-cli-command-surface` | PASS | schema 1；声明、实际、唯一命令均为 440，缺失为 0 |
| `arca-source-line-note-cli-boundary` | PASS | 源码行批注 CLI 为 0；明确 `tab annotations` 仅浏览器标签 |
| `arca-desktop-window` | PASS | `running=true`、窗口 available、runtime ready |
| `arca-real-candidate` | PASS | `head=d1bb6bf5719c`、`tree=5f5bcea95a7d`，候选可读 |
| `arca-real-worktree-note` | PASS | 真实 UI 在 `src/b.txt:2` 创建并持久化批注 |
| `arca-browser-tab-annotations-boundary` | PASS | 返回 `browser_no_tab`，没有把浏览器标签误作源码批注 |
| `arca-file-diff` | PASS | `src/b.txt` diff 可打开 |
| `arca-file-open-line` | PASS | 打开 `src/b.txt:2` 并聚焦 |
| `arca-copied-note-parse` | PASS | 解析出 1 条 note；SHA-256 与原文固定；稳定 id 为 `arca-clipboard-fbae4b79ac21` |
| `arca-real-note-import` | PASS | 首次导入成功；重复同步返回 duplicate，数据库仍只有 1 行 |
| `review-copy` | PASS | 隔离副本 commit 与冻结 `finalHead` 一致 |
| `committed-diff` | PASS | 完整 tree diff 与独立 `git diff-tree` 一致 |
| `uncommitted-diff` | PASS | staged、unstaged、untracked 集合精确；干净文件不因 Windows CRLF 误报 |
| `annotation-import` | PASS | 批注绑定审阅会话、候选与行范围 |
| `feedback-one-input` | PASS | 确认前恰好 1 份 input，确认后 2 份；重放返回 duplicate，不再新增 |
| `annotation-expire` | PASS | 新候选使旧会话 stale；重定位到第 2 行仍要求重验，旧会话提交被拒绝 |
| `offline-degradation` | PASS | Pi 离线状态为 `offline`，未同步 note 保留；授权撤销后回退 Pi 和 4 步手动打开计划 |
| `manual-open-fallback` | PASS | 生成 4 个安全步骤与工作区目录引用，不拼 shell |
| `revocation-falls-back-to-pi` | PASS | 授权签发、撤销、拒绝重放并回退 Pi 手动路径 |
| `arca-done-not-delivered` | PASS | 审阅循环前后 Ticket 均为 `DRAFT`，Arca done 未写成 Pi 交付 |
| `linux-platform` | NOT_RUN | 当前主机不是 Linux，没有可用 WSL/Docker/VM 发行版；CI 需要禁止的 push |

## 真实 Arca 路径

1. 真实 Arca `v1.4.215` 窗口打开隔离候选，并定位到 `src/b.txt` 第 2 行。
2. 在桌面 UI 创建批注：`P2-018 acceptance: clarify the added line.`。
3. 使用受支持的“复制所有笔记”得到精确文本：

   ```text
   File: src/b.txt
   Line: 2
   User comment: "P2-018 acceptance: clarify the added line."
   ```

4. 新增的纯浏览器安全解析器把原文解析为一条行批注；输入 SHA-256 为 `91dfa6cba03a6282eba840c4d720ffdee194609c09a3cafba9e855a8d46daf19`，稳定 id 为 `arca-clipboard-fbae4b79ac21`。
5. 临时 Pi Store 首次导入成功，重复同步返回 duplicate，数据库行数保持 1。

这条链路证明真实桌面批注可以回流；`tab annotations` 与文档/issue comment 均未冒充源码行批注。

## 本轮修复

- 新增 `packages/contracts/src/annotation-clipboard.ts`，解析真实 Arca “复制所有笔记”格式并生成稳定去重 id；3/3 合同测试通过。
- `apps/web/src/assistant/ReviewFeedbackPanel.tsx` 接受真实剪贴板文本；组件测试 23/23 通过。
- 为解析器增加 `@superagent/contracts/annotation-clipboard` 子路径导出，避免 contracts 根入口的 `node:crypto` 被带入浏览器包；生产 Vite 构建已恢复通过。

## 未运行与边界

- **Linux**：`NOT_RUN`，不得写成 Windows/Linux 两端都已实跑。
- **真实连接器进程配对/传输**：`NOT_RUN`。实际支持路径是桌面 UI 创建批注后“复制所有笔记”回流。
- **真实 Arca 断网运行时操作**：`NOT_RUN`。本轮 `offline-degradation` 验证的是 Pi 的离线状态模型，撤销授权后验证的是 Pi 手动降级。
- **真实付费模型/外部 Worker/外部消息**：未启用，也不是 P2 审阅闭环的前置。

阶段汇总见 `docs/assistant-fusion/P2-RESULTS.md`。
