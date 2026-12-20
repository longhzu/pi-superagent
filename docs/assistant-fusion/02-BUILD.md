# 02 · 编译、验证与回退方案

对应 [架构书](01-ARCHITECTURE.md)、[执行任务书](README.md) 和 [原子任务清单](03-ATOMIC-TASKS.md)。所有 Pi 命令都在 **pi-superagent 仓库根目录**执行。下列脚本只编译、测试和临时自检，不部署、不推送。不要从 docs 子目录执行。每步非零退出即停，记录根因。

## 1. 先跑通 Pi 基线

| 环境 | 要求 |
|---|---|
| 本地开发 | Windows x64 + PowerShell，或 Linux；Git、Node.js 24.x、npm 11.x。当前实测 Node 24.14.1、npm 11.11.0。以 package-lock.json 锁定依赖，不混用 pnpm |
| Linux 验收 | Ubuntu 24.04、Node 24、npm 11、Git、bash；完整脚本验收准备 pwsh，按日志记录平台跳过项。Worker 真实联调另需项目对应 CLI、模型与主机权限 |
| P0 范围 | 无需安装 Arca、Docker、Hindsight、真实模型或远端服务器。基线必须用空白测试数据目录，禁止连真实控制库 |

~~~sh
git status --short --branch
git rev-parse HEAD
node --version
npm --version
git --version
npm ci
node docs/assistant-fusion/build.mjs
~~~

- 仅首次安装或锁文件变化时运行 npm ci；它会重建 node_modules。使用独立开发副本，保留原工作区改动。若 npm 默认缓存写入被拒，PowerShell 可改用下条命令替代 npm ci：

~~~powershell
npm ci --cache (Join-Path $env:TEMP 'pi-assistant-npm-cache') --no-audit --no-fund
~~~

- 若 Windows 受限目录出现 esbuild 的 “Cannot read directory … Access is denied” 或 Vite 配置加载失败，可用下列已验证替代路径。它仍编译四个工作区并跑自检，只更换 Vite 配置加载方式；类型错误、缺依赖、真实测试失败不能用它跳过。

~~~sh
node docs/assistant-fusion/build.mjs --native-web
~~~

## 2. 命令分别证明什么

| 命令 | 作用 |
|---|---|
| node docs/assistant-fusion/build.mjs | 类型检查 → 构建 → 基线隔离自检；不含全套测试 |
| node docs/assistant-fusion/build.mjs --verify | 类型检查 → 构建 → npm test → npm run verify:harness → 基线自检 |
| node docs/assistant-fusion/build.mjs --p0 | 同上，最后启用新开关并检查新首页与空账本；实现 P0 后必须通过。可与 --native-web 合用 |
| node docs/assistant-fusion/smoke.mjs | 仅检查已编译产物，改过源码必须先重新构建 |
| node docs/assistant-fusion/smoke.mjs --p0 | 仅验证新版空库读路径；不代表统计、迁移和 UI 已验收 |

**原生顺序**：npm run check 已按 typecheck → build → test → verify:harness 排好。构建顺序为 contracts → worker-agent → server → web。Linux 工作流原为先 test 后 build，A27 和若干导入依赖 dist。P0-002 已将 .github/workflows/linux-regression.yml 的安装后步骤改为 npm run check，再运行隔离自检（smoke.mjs）；P0 接口完成后增加 --p0。保留原权限限制。若 CI 要单独检验本目录，给 push 和 pull_request 两处 paths 加 docs/assistant-fusion/**。不要通过删除断言、自动生成 PASS 或提交 dist 来修复。

**产物清单**：packages/contracts/dist/index.js、apps/worker-agent/dist/boundary-gate.js、apps/server/dist/index.js、apps/web/dist/index.html 及 assets。Worker 宿主是 apps/worker-agent/scripts/worker-host.mjs，不在 dist 中。运行包还需匹配的 workspace 依赖、config、Worker 脚本和运行时资源，仅复制四个 dist 目录不能独立部署。不得把 var、凭据、真实数据库、测试账号或用户输入打包。

## 3. 自检如何工作

[smoke.mjs](smoke.mjs) 检查外部来源总开关已关闭，创建专用临时目录、空项目 YAML、占位凭据和独立 Worker 通道，以随机本机端口启动已构建的服务。模型上游指向本机拒绝请求的临时服务。验证健康响应的进程 ID、首页 HTML、未登录的 401、真实面板登录、brief 与 stats 空数据、模型请求计数为 0。结束后只停止本次启动的进程并清理本次临时目录。--p0 另测 home.focus、counts.active 及 work-items.total。脚本不会派发工单，不需要人工获取密码。

**为什么不用裸 npm start 代替自检**：入口会打开数据库、拿租约、恢复或中断既有任务、启动调度。ModelBroker 构造时仍会读取凭据，PI_SUPERAGENT_SIMULATED=1 只是标记，不能保证不访问上游。

| 配置 | 当前行为 / 约定 |
|---|---|
| PI_SUPERAGENT_HOME | 默认仓库 var；其下 data/control.db、control/panel/bootstrap.secret、control/agent/auth.json。开发测试与生产必须分离 |
| PI_SUPERAGENT_PROJECTS | 默认 config/projects.yaml。开发使用单独的空白配置，注册项目只选测试仓库 |
| PI_SUPERAGENT_PORT / PI_SUPERAGENT_BROKER_PORT | 默认 4317 / 4318，均限 127.0.0.1。登录使用与服务一致的 Origin 与 Host，写入要带会话和 x-csrf-token |
| PI_SUPERAGENT_WORKER_PIPE | Windows 本机命名管道；Linux 为绝对路径 Unix socket，长度受限。独立实例不得复用生产 Worker 通道 |
| PI_SUPERAGENT_UPSTREAM_URL | 真实联调由部署方提供；测试用本机隔离端点。真实密钥只进服务受保护的配置，禁止打印、写入报告或提交 |
| PI_SUPERAGENT_ASSISTANT_HOME_V2 | **拟新增**；1 启用新版，默认关闭。P0 自检已传入；现版本不会读取该变量 |

**人工交互验收**：执行 AI 在 P0 增加独立 fixture 启动入口或浏览器集成测试，沿用上述隔离策略，种入 [验收样本](README.md#acceptance)，通过已构建服务同源页面登录。现有 npm run dev:web 只启动 Vite，不能据此断言登录可用；不要放宽 Origin 检查。记录桌面、窄屏、键盘和断线恢复结果。HTML 自检不代替浏览器验收。

## 4. 实施后的验证与发布

局部开发可用下列命令；涉及 contracts 或依赖构建产物的测试先编译。新测试名称按实际新增文件调整，确认测试确实被发现。

~~~sh
npm run test --workspace @superagent/server -- src/assistant src/store/assistant-orchestrator.test.ts src/delivery/delivery-service.test.ts src/source/acceptance/a27-seed-contract.test.ts
npm run test --workspace @superagent/web -- src/api.test.ts --configLoader native
~~~

P0 交付前在干净 Linux 副本执行：

~~~sh
npm ci
node docs/assistant-fusion/build.mjs --p0
~~~

- 在 Windows 与 Linux 分别列出结果。平台跳过和没有权限执行的项目写 SKIP / NOT_RUN。真实工程验证另用 npm run test:worker-integration；真实付费模型验收另走受控 Linux 环境的 npm run accept:panel-linux，要求 PI_SUPERAGENT_REAL_AUTH_FILE、可用模型和适配的上游；此两项不是普通首页开发的前置。不要为运行自检启用完全访问。
- 生产发布另行安排：记录提交、锁文件摘要、工具版本、构建和测试结果；暂停新派工，核对在途任务，使用 SQLite 一致性备份或停写且关闭连接后备份，不能仅复制活动 WAL 库的主文件。先在副本验证迁移、integrity_check、foreign_key_check、前后计数、重启与恢复，再切换版本。
- 先关闭新界面开关并验证旧首页，再对测试实例启用，核对新旧口径。回退首先关闭展示开关并重启隔离实例；数据库迁移只做增量。回退程序前验证旧版兼容和新增事件追平。若迁移后已有新记录，不允许用旧备份直接覆盖；保留新库，在副本修复或对账恢复后再切换。

## 5. P2 才需要的 Arca Windows 编译

首选已发布的 Windows x64 包做能力探测。只有需要修改桌面侧源码时才独立构建，**不要把 Arca 放进 Pi 的 npm workspaces**。下列命令来自标签的 package.json，未在本次执行桌面打包。使用单独目录、Node 24、pnpm 12.18.0；准备 Windows C++ 构建工具、Python 与 Rust 工具链，按该标签的原生依赖要求补齐。不要在有发布凭据的环境构建测试包。

~~~sh
git clone --depth 1 --branch v1.4.215 https://github.com/kelly-create/Arca.git Arca-v1.4.215
~~~

切换到 Arca-v1.4.215 根目录后执行：

~~~sh
git rev-parse HEAD
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build:desktop
pnpm run ensure:electron-runtime
pnpm exec electron-builder --config config/electron-builder.config.cjs --win nsis --x64 --publish never
~~~

预期提交 5324b86325dcc7d71e0a1aa77cbb3f94f9532d0f。标签仍使用 orca 命令名，安装后先核实 CLI 是否在 PATH、能否识别审阅副本及桌面窗口。无窗口、CLI 不可用或版本不匹配时，展示手动打开路径和 Pi 证据页。验证桌面安装包、审阅回传和离线降级后才可称 P2 通过。

## 6. 本次基线记录

2026-12-16，Windows 同一 Pi 提交的独立副本：npm ci 使用临时缓存及 --ignore-scripts；四工作区类型检查通过，--native-web 构建及基线自检通过，verify:harness 单独通过。之前抽测的 68 项 Pi 测试不是全套。新版 --p0 自检在未开发的 /api/assistant/home 得到预期 404，说明旧版不能误报新版成功。本次没有完成全量 Linux 验收、真实模型调用、Arca 打包或部署。
