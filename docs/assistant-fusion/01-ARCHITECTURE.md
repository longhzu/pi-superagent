# 01 · Pi × Arca 助理系统架构书

版本 1.0 · 2026-12-16 · 实施基线：Pi 75b1f48 / Arca v1.4.215（5324b86）  
读者：执行 AI、开发者、验收人。本文是**待实现的设计契约**；现成能力与新增工作分列。范围与验收样本看 [任务书](README.md)，逐项领取与完成条件看 [原子任务清单](03-ATOMIC-TASKS.md)，命令看 [编译方案](02-BUILD.md)。

## 1. 产品决定

用户始终从 Pi 原有的「哆啦A屁」进入。打开后十秒内能回答：**我交代了什么？到哪一步？需要我做什么？之前做过哪些事？** 不要求用户记工单号、读日志、手工对比几个代理的结论。首页、进度追问和统计详情取自同一份后端数据。

| 阶段 | 应交付 | 不依赖 |
|---|---|---|
| P0 · 第一版 | Pi 助理首页、活动和历史账本、当前进度、可追溯的统计、对话查询、现场恢复；澄清与审批仍走原流程 | Arca、真实模型、向量库、新部署平台 |
| P1 · 操作可靠性 | 计划歧义确认、按目标停止及回执、跨工单整体验收流程、通知合并 | 允许自动开工或自动外发 |
| P2 · 桌面审阅 | Arca 定位审阅副本、批注回流、版本冲突处理 | 让 Arca 成为第二个调度器 |

**固定边界**：主仓库是 Pi。继续使用 npm workspaces、React、Fastify、Node SQLite 与现有 Worker。不给 P0 引入 Electron、第二套任务数据库或消息中间件。保留全局和项目会话、原有助理页开关、原任务页和批准入口。原有 Worker、预算、审批、证据验收逻辑不能被界面绕过。

## 2. 组件和数据流

~~~mermaid
flowchart TB
  H[用户] <--> U[Pi 助理首页 / 对话 / 历史抽屉]
  U -->|查询| Q[WorkItemQueryService]
  U -->|现有建单、澄清和审批| C[Pi 控制服务]
  C --> R[调度器与 Worker]
  R --> V[检查、复核及交付审计]
  C --> S[(SQLite 原业务表与目标账本)]
  V --> S
  S --> Q
  Q -->|结构化事实与下一步| U
  U -.按需审阅.-> B[桌面连接程序 P2]
  B <--> A[Arca 隔离审阅副本]
  B -.带版本的批注草稿.-> U
~~~

| 模块 | 现有落点 | 新增职责，文件名可按相邻惯例调整 |
|---|---|---|
| 共享契约 | packages/contracts/src/index.ts | 导出 work-items.ts 的 DTO、枚举和错误码；前端不重复定义状态算法 |
| 事实写入 | apps/server/src/store/{schema,store}.ts | 在现有事务中记录原始目标、来源与参与事件。状态和证明仍以原业务表为准 |
| 汇总 | apps/server/src/assistant/ | work-item-query.ts 统一查询；work-item-status.ts 纯函数；progress-intent.ts 处理确定性进度查询 |
| API | apps/server/src/{app,index}.ts | 注入只读查询服务，复用认证、功能开关和错误处理；读请求不触发派工或写已读 |
| 助理交互 | apps/web/src/{App.tsx,api.ts,styles.css} | 原 AssistantPage 内挂载 assistant/ 下的 FocusReport、DecisionList、HistoryDrawer、EvidenceDrawer，沿用样式 |
| 任务执行 | AssistantOrchestrator、Scheduler、DeliveryService | 保持权责；只在必要位置发出确定性事件。禁止展示层设置 DELIVERED |

## 3. 首页及对话契约

以下为**验收样例**，严禁在生产界面写死示例数据。

> **订单系统 · 防止重复下单**　已验收 2/4 步 · 正在验证第 3 步  
> 你要求：只修重复提交，先别上线。  
> 14:32 连续点击仍产生两笔订单。后台正在修复，暂时不用你操作。  
> 下一步：用新版本重测，通过后再独立复核。〔查看依据〕〔调整要求〕  
> **另外有 1 件等你决定**　月报是否包含退款订单？〔去回答〕  
> **今天**　新交代 2 件 · 已验收 1 件　｜　**当前**　处理中 1 件 · 等你决定 1 件  
> 〔看我做过什么〕〔切换项目〕

1. 保留现有导航、会话列表、对话输入和计划入口。在助理汇报位置呈现“离开后变化 → 当前一件 → 等你决定 → 期间统计”；明细按需展开。默认显示名称而非 ID；状态同时给出文字，颜色不是唯一信息。技术指标、Token 与原工单统计折叠并标明单位。
2. 焦点顺序：本人显式选中且仍有权查看的目标 → 上次同项目焦点 → 等本人决定 → 受阻 → 最近活动。轮询不自动跳走；无活动时显示最近成果和新建入口，没有任务就明确写“还没有任务”。项目切换立即清空前一项目内容并丢弃旧请求响应。
3. 点数字打开同口径历史清单；点标题展开目标、原话、必要步骤、当前依据、阻碍、责任人、时间线和成果。关闭后回到原焦点。窄屏单栏，键盘可操作，抽屉支持 Esc，输入法组词时不发送；只对实质变化做读屏通知。
4. “进度如何／做到哪了／今天做了什么／上周完成了哪些”及明确命令由本地查询路由优先处理，读取与 UI 相同的服务，零模型调用。无明确目标且存在多个候选，返回带标题选项；不自动建单。混合查询与执行请求先拆分并确认执行部分；正常聊天保留原逻辑。审批只走原审批端点，普通“好”不能授权。
5. 沿用约 2 秒首页刷新，明细按展开请求；替换重复统计轮询，后台页降频。失败保留上次成功结果并标注时间，禁止显示“全部完成”或用 0 填充失败。重连按版本追平。按用户、项目、会话保存焦点、草稿和阅读位置；草稿仅本地，退出清除，禁止进入日志。只有显式“已看过”才提升已读游标。

## 4. 目标账本与迁移

**一个用户目标 WorkItem = 统计的一件事。** 一个目标可有多个计划版本，每版有若干必要步骤；一个步骤可因返工关联多张工单，每张工单只能属于一个目标。独立工单也有目标，未拆解时没有虚构步骤。会话只是入口，同一会话能关联多个目标。参与一件事不等于发起它。

基线数据库迁移到 v24，新增下一可用版本（当前 v25），使用 Store.migrate / schema_migrations 和原事务；不改旧迁移。建议逻辑表如下，字段按 SQLite 现有 snake_case 命名，时间存 UTC ISO，ID 和外键为 TEXT：

| 表 | 至少包含的字段与约束 |
|---|---|
| work_items | id PK、project_id、owner_actor 可空、origin_kind、origin_key、title、original_request 可空、source_message_id 可空、created_at；唯一 (project_id,origin_kind,origin_key)，索引 (owner_actor,project_id,created_at,id) |
| work_item_revisions | item_id、revision、plan_id 可空且唯一、goal、acceptance_json、created_at、change_reason；主键 (item_id,revision)，当前版为最大已确认版本。首版创建即登记，后续草案不算已确认 |
| work_item_tickets | ticket_id PK 指向 tasks，item_id、revision、step_id 可空、role（standalone/step/integration）、attempt；外键到目标版本，索引 (item_id,revision,step_id,attempt)；同一逻辑步骤的 attempt 不重复，空 step_id 按 role 归组 |
| work_item_events | seq INTEGER PRIMARY KEY AUTOINCREMENT、item_id、revision、actor 可空、kind、occurred_at、source_kind、source_id、payload_json；唯一 (source_kind,source_id,kind)，索引 (item_id,seq)、(actor,kind,occurred_at,item_id)。来源 ID 要能区分多次决定，禁止存密钥、整段日志和模型推理 |
| work_item_reads | actor、scope_key（global 或 project:ID）、last_seen_seq；联合主键，更新取最大值且不得越过已返回游标 |

**写入规则**

- 计划在 Store.createAssistantPlan 同一事务中登记目标和版本，origin_key 对新计划优先用持久化用户消息 ID，关联 plan_id；重放同一条消息不能再建计划。保留原始用户文本，不用模型生成的 summary 冒充。独立目标在 Store.receiveEvent 的建单事务中以来源事件 ID 登记；任务页新增可选幂等键，重试复用，跨身份或同键不同内容拒绝。已存在来源事件先校验归属再返回。
- 计划步骤由 assistant-orchestrator.ts 传入 planId、stepId、stepKey。按服务端已知计划、项目和 actor 校验后，在建单事务中挂接，禁止信任外部载荷自报身份。即使在 submit 后、回填 step.ticket_id 前崩溃，重启重放仍落在同一目标。旧任务关系统一由幂等对账器修复，冲突记录隔离待查，不猜所属。
- 后端把创建、状态变化、澄清、审批、批注、交付及撤回纳入同一事件序列。记录真实会话操作者；自动事件标 system，不从任务所有者反推谁批准。原 task_events.seq 与 assistant_plan_events.seq 各自独立，不可直接比较。复用原表事实，同事务写事件或按来源主键补录；启动对账，跨事务窗口缺证据时从严显示“待核实”。
- 回填顺序：先 assistant_plans 及其步骤，再按已校验的 local_panel 来源映射漏挂步骤，最后处理独立工单。对旧计划原话不明时标“历史摘要”，无法归属者只入有权限的项目清单，不算入“我”。不得按标题、相邻时间或 assistant_messages.ticket_id 直接归属，追问也会引用他人的工单。分批可续跑，重复两遍结果一致。回填未完标数据范围，不报全量。
- 为每次影响列表或数字的变化维护单调 revision 游标（可用统一事件 seq）；用户已读不改变业务版本。读路径用单次一致快照，禁止按每行循环查数据库。避免每次首页 GET 进入 Store.transaction 的 BEGIN IMMEDIATE 写锁；使用短只读事务或等效一致查询。

## 5. 进度、状态及统计的唯一算法

**进度**：只计算当前版本的必要步骤；默认全部必要。某一步仅在最新有效尝试已交付且证明仍有效时计 1，失败、跳过、已取消、没有证据均不计。显示“已验收 2/4 步”，不把步骤比例称为工时百分比。并发执行显示当前步骤名称及另几项并行；无步骤时 done/total 均为 null，仅显示阶段。更改方案时解释新分母。前端不能用时间、聊天次数或 Token 推算进度。

**目标状态**：后端先解析每张有效工单，再按下表从上到下取首个匹配项；无论主状态如何，另给 runningCount、pendingDecisionCount 和阻碍明细，跨项目不得串单。

| 状态 | 判定与显示 |
|---|---|
| ACCEPTED 已验收 | 当前版满足下述有效交付条件，没有未结束的必要工作 |
| CANCELLED 已取消 | 明确取消且已无在途任务；仅取消计划而仍有运行项时显示“已停止后续安排，仍有 N 项在执行” |
| NEEDS_YOU 等你决定 | NEEDS_CLARIFICATION、AWAITING_CONFIRMATION、WAITING_USER 或有本人可处理的待批动作；仅展示真实可操作项 |
| BLOCKED 受阻 | 必要步骤 FAILED/SKIPPED、未替换的取消步骤、PARTIAL、PAUSED、INTERRUPTED、BUDGET_EXHAUSTED、BUDGET_UNMETERED、撤验、待整体验收或证据冲突，且没有覆盖该阻碍的有效修复尝试 |
| ACTIVE 处理中 | PREPARING、RUNNING、VERIFYING、REVIEWING、WAITING_REVIEW、WAITING_INPUT、WAITING_TRIGGER；等待条件照实描述，不当作用户待办 |
| QUEUED 待开始 | DRAFT、QUEUED、尚未派发的计划。未知枚举从严标待核实，禁止默认为通过 |

**验收与撤验**：单工单须为 DELIVERED，最后有效 delivered 事件的 finalHead/finalTree 与当前有效检查、复核证据一致，无后续 delivery_invalidated。沿用 DeliveryService 的校验与审计，不在轮询时重跑检查。多张必要工单各自通过不代表组合通过：需绑定当前版所有必要产物的整体验收工单和有效交付记录。P0 未有整体验收就显示“步骤已完成，待整体验收”；P1 增加同一候选版本联测和原目标验收，绝不自动合并或发布。旧版计划状态 COMPLETED 不能覆盖最新失效证据。

**统计**：以 Asia/Shanghai 自然日、周一为周首，区间 [起始日 00:00, 结束日次日 00:00)，转 UTC 比较。新增按首次创建；完成按当前有效版本的有效验收时间，不能使用 tasks.updated_at。撤验后回减旧期间，重新验收仅计最新有效期间，历史时间线保留两次经过。当前在办是查询时快照，单列 ACTIVE、NEEDS_YOU、BLOCKED、QUEUED；不得相加冒充今日新增。每个数字按不同目标 ID 去重，统计不得使用 brief.activeTickets 的 100 条截断列表。参与件数按本人明确动作所涉及的不同目标计，另列动作次数。本人发起和参与可重叠，不直接求和。模型不可用仍能查全量。

## 6. 接口契约（新增，路径相对 /api/assistant）

所有接口要求原会话、assistant 开关、服务端项目范围校验。当前部署为单 Administrator；引入 actor 字段是为了记录真实来源，不能宣称已有多用户权限系统。不可从查询参数接受任意 actor。全局会话限可见项目；项目会话必须与 projectId 匹配。保留原 brief、stats、ledger、plans、sessions 及任务接口的返回格式；原统计显示“工单”，不得偷换成“目标”。

| 方法与路径 | 参数、返回语义 |
|---|---|
| GET /home | projectId、sessionId、focusId 可选；period 默认 today；返回下方结构。无目标 focus=null，数字为 0；查询失败走错误分支 |
| GET /work-items | projectId、sessionId、role=owner（默认）/participant/project，metric=created/accepted/participated/current，period=today/week/lastWeek/month/custom，from/to 为本地日期且含首尾，current 另传 state；可选 q、snapshot、cursor、limit（默认 20，上限 100）。返回 {snapshot,total,items,nextCursor}，排序依据时间降序、ID 降序。新增与验收默认 owner；参与指标指定 participant |
| GET /work-items/:id | 返回 {item,originalRequest,revision,steps,activities,evidence,nextCursor}；校验范围，时间线分页。证据只返回有权限的引用和有效标记，下载复用 Pi 已认证端点 |
| POST /read-cursor | {scopeKey,seenSeq,snapshot}；复用原 Origin、Host、CSRF 与会话检查，只提高本人该范围的已读位置；校验服务端签发的对应范围游标，重复请求无副作用 |

示例响应字段（省略部分明细，示例数字非真实项目）：

~~~json
{
  "asOf":"2026-12-16T06:32:00.000Z", "timezone":"Asia/Shanghai", "scopeKey":"project:orders",
  "snapshot":"opaque-version", "seenSeq":183, "coverage":"complete",
  "focus":{
    "id":"W-42", "title":"防止重复下单", "projectId":"orders", "revision":2,
    "state":"ACTIVE", "phase":"VERIFYING", "done":2, "total":4, "runningCount":1,
    "lastFact":"候选版本已生成", "factAt":"2026-12-16T06:31:00.000Z",
    "currentAction":"重测连续点击", "nextAction":"通过后独立复核", "nextActor":"system",
    "blockers":[], "pendingDecisionCount":0, "evidenceRefs":["T-42/event/181"]
  },
  "counts":{"created":2,"accepted":1,"participated":1,"active":1,"needsYou":0,"blocked":0,"queued":0},
  "changes":[], "decisions":[]
}
~~~

- snapshot 是带作用域、有效期和统计边界的防篡改版本标识，包含业务水位、用户、范围和期间。seenSeq 是可提交的已展示序号，POST 另带对应 snapshot 作为已返回上界。列表分页键绑定筛选；数字和明细必须用同一查询函数。水位或日期边界变化导致无法重现时返回 409 SNAPSHOT_STALE，客户端刷新数字和第一页并说明，不混用新旧页。首次访问从当前概况开始；历史补录不伪装为刚发生。
- 查询参数用现有 Zod 风格校验；400 非法参数、401 未登录、403 功能停用或写校验失败、404 不存在或不可见、409 版本冲突、503 暂不可用。不要在错误中暴露绝对路径或凭据。已有接口沿用原错误契约。
- P0 通过现有会话消息接口增加确定性查询分支，复用原消息去重键。绑定明确的焦点 ID 并重新校验，不让模型生成状态、数字或批准动作。模型只可解释已提供的事实，推测明确标识；无证据写“尚未核实”。

## 7. P1/P2 边界与失败处理

**P1**：模糊目的变成一条待澄清问题，移除“目标含糊时自行选择行为”的规划要求并做服务端校验。停止分为“停止后续派发”与“同时请求停止指定工单”，先展示项目、标题、在途 ID，提交绑定确认时的版本和 ID 集合；变更需重确。复用计划取消及 Scheduler.cancel，禁止拿第一个活跃任务当当前任务。结果按单返回已停止、处理中、失败或未知，不能暗示已撤销外部操作。审批、合并、发布分开。

**P2**：先验证 Arca v1.4.215 实装的 orca CLI / 插件能力；建立 (projectId,itemId,ticketId,hostId,workspaceId,baseCommit,finalHead,finalTree) 映射。浏览器不直接执行命令，不把管理员 Cookie 交给 Arca。先用手动打开审阅副本和复制批注；再评估经配对的本机连接程序，由连接程序主动取短期、单工单授权的审阅描述，只允许固定动作和已登记仓库相对路径。Windows 与 Linux 按仓库身份和提交映射，不能直接拼路径。已提交的干净工作区要比较 baseCommit 与 finalHead，不能只看未暂存差异。禁止改 Pi 冻结副本。

批注回传含 noteId、版本、文件、行范围、正文、来源；校验绑定与权限，按票据和批注版本去重。候选过期要求重新定位；只生成供用户确认的反馈草稿，确认后走原工单 inputs，终态转关联返工。不把 Arca 的 done 映射为 DELIVERED。连接断开退回 Pi 证据页。复制 Arca 实质代码时保留 MIT 版权许可；跨仓库发布前单独核对 Pi 授权。

## 8. 交付约束

P0 新界面由服务端配置的独立开关控制，建议 PI_SUPERAGENT_ASSISTANT_HOME_V2=1 启用，默认旧页。开关关掉只回退展示和新增入口，保留账本写入与追平，原 assistant 总开关始终优先。测试环境须显式打开新开关。首页查询不得写审批、触发模型、修改工单或自行核验文件。验收样本见 [任务书](README.md)，可领取的执行顺序与逐项证据见 [原子任务清单](03-ATOMIC-TASKS.md)。
