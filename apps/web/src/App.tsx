import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, Bot, Check, CheckCircle2, CircleStop, ClipboardList, ExternalLink, FileCheck2, FolderGit2, LayoutDashboard,
  Inbox, ListTodo, LoaderCircle, LockKeyhole, LogOut, Play, RefreshCw, Route, Settings, ShieldCheck, TriangleAlert, X,
  Server,
} from "lucide-react";
import type { ProjectPolicy, ReleaseApproval, TaskProposal, TicketDetail } from "@superagent/contracts";
import {
  api, setCsrf, type Detail, type IncidentView, type MachineView, type Overview, type RouterView, type Session,
  type Settings as SettingsData, type SourceView,
  type AssistantLedger, type AssistantMessage, type AssistantPlanWithSteps, type AssistantSession,
  type AssistantTaskStats, type ProjectBrief,
  getAssistantLedger, getAssistantStats, getProjectBrief, listAssistantMessages, listAssistantPlans,
  listAssistantSessions, openAssistantSession, postAssistantMessage, cancelAssistantPlan, setFeatureFlag,
  type FullAccessGrant, type FullAccessView, getFullAccess, setFullAccess,
  type ReleaseProposal,
  type ReleaseProposals,
  type WhyTrace,
} from "./api.js";
import { AssistantHome } from "./assistant/AssistantHome";
import {
  clearDraftIfUnchanged, createLocalStateStore, localStateKey, restoreLocalState, updateLocalState,
} from "./assistant/local-state";

type View = "overview" | "assistant" | "tasks" | "coordination" | "approvals" | "sources" | "machines" | "settings";
const activeStates = new Set(["PREPARING", "RUNNING", "WAITING_USER", "VERIFYING", "REVIEWING"]);
const stateLabels: Record<string, string> = {
  DRAFT: "分析中", NEEDS_CLARIFICATION: "等你回答", AWAITING_CONFIRMATION: "等你确认", QUEUED: "排队中",
  PREPARING: "准备中", RUNNING: "执行中", WAITING_USER: "等你操作", VERIFYING: "验证中", REVIEWING: "复核中",
  WAITING_INPUT: "等待捎话", WAITING_TRIGGER: "等待触发", WAITING_REVIEW: "等待复核", PAUSED: "已暂停",
  DELIVERED: "已交付", PARTIAL: "部分完成", FAILED: "失败", CANCELLED: "已取消",
  BUDGET_EXHAUSTED: "用量已达上限", BUDGET_UNMETERED: "计量异常", INTERRUPTED: "已中断",
  STARTING: "启动中", WAITING_CHILD: "等待子任务", COMPLETED: "已完成",
  PLANNED: "已规划", WAITING_DEPENDENCY: "等待前置步骤", READY: "可执行",
  READY_FOR_FINALIZATION: "等待 Pi Lead 收尾",
  STORED: "已保存", ASSIGNED: "已分配", OBSERVED: "已读", ACTED: "已处理", HANDED_BACK: "已退回",
  DROPPED: "已丢弃", EXPIRED: "已过期", DELIVERY_FAILED: "送达失败",
  PENDING: "待批准", APPROVED: "已批准", DISPATCHED: "已发出", SUCCEEDED: "已成功", UNKNOWN: "待核对",
  ACTIVE: "进行中", CLOSED: "已结束", PROCESSING: "处理中", ROUTED: "已分派", IGNORED: "已忽略",
  PASS: "通过", FAIL: "未通过", NOT_RUN: "未运行",
};
const featureInfo: Record<string, { label: string; hint: string }> = {
  persistentRouter: { label: "持续调度", hint: "重启电脑后，任务进度和消息不会丢失" },
  mailbox: { label: "任务捎话", hint: "任务执行中可以随时给它补充新要求" },
  outboxSkeleton: { label: "外发审批", hint: "对外发送任何内容前，先经你人工批准" },
  dynamicSubagents: { label: "子助手", hint: "主助手可以把工作拆分给多个子助手" },
  multiWorker: { label: "多任务并行", hint: "允许多个任务同时执行" },
  heterogeneousExecutors: { label: "多执行器", hint: "允许 Pi 之外的真实执行器受控接入" },
  codexExecutor: { label: "Codex 执行器", hint: "允许受管的 Codex 进程执行限定任务" },
  claudeExecutor: { label: "Claude 执行器", hint: "Claude 适配器尚未通过真实接入验收" },
  opencodeExecutor: { label: "OpenCode 执行器", hint: "OpenCode 适配器尚未通过真实接入验收" },
  teamOrchestrator: { label: "团队工作流", hint: "由 Pi Lead 持久化编排计划、步骤和返工" },
  externalSources: { label: "外部消息源", hint: "接收来自 GitHub、飞书等外部平台的任务" },
  hindsight: { label: "长期记忆", hint: "跨任务记住经验教训" },
  watchdog: { label: "看门狗", hint: "独立进程随时监督系统是否健康" },
  remoteDaemon: { label: "多机执行", hint: "把任务分派到其他电脑执行" },
  assistant: { label: "哆啦A屁", hint: "全局助理与项目助理：面板常驻首页，用对话建单、追问和查看项目汇总" },
  assistantOrchestrator: { label: "助理编排", hint: "让助理把目标拆成计划并按依赖逐个下发工单" },
};
const roleLabels: Record<string, string> = { Router: "调度", Worker: "执行", Reviewer: "复核" };
const severityLabels: Record<string, string> = { low: "轻微", medium: "中等", high: "严重" };

/** Flags an operator may switch from the Panel; the rest stay read-only here. */
const toggleableFeatures = new Set(["assistant", "assistantOrchestrator", "hindsight"]);
function FeatureTags({ features, onToggle, busyName }: { features: object; onToggle?: (name: string, enabled: boolean) => void; busyName?: string | null }) {
  return <div className="tag-list">{Object.entries(features as Record<string, boolean>).map(([name, enabled]) => {
    const info = featureInfo[name] ?? { label: name, hint: name };
    if (onToggle && toggleableFeatures.has(name)) {
      return <button type="button" className={`tag ${enabled ? "enabled" : "off"} tag-toggle`} key={name} title={`${info.hint} · 点击${enabled ? "关闭" : "开启"}`} disabled={busyName === name} onClick={() => onToggle(name, !enabled)}>{info.label} · {enabled ? "已开启" : "未开启"}</button>;
    }
    return <span className={`tag ${enabled ? "enabled" : "off"}`} key={name} title={info.hint}>{info.label} · {enabled ? "已开启" : "未开启"}</span>;
  })}</div>;
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  // The assistant is the landing page: opening the Panel shows its report first, and /settings can turn it off.
  const [view, setView] = useState<View>("assistant");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [sources, setSources] = useState<SourceView | null>(null);
  const [machines, setMachines] = useState<MachineView | null>(null);
  const [incidents, setIncidents] = useState<IncidentView | null>(null);
  const [fullAccess, setFullAccessView] = useState<FullAccessView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stopOpen, setStopOpen] = useState(false);

  const loadOverview = useCallback(async () => {
    try { setOverview(await api<Overview>("/api/overview")); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
  }, []);
  const loadDetail = useCallback(async (id: string) => {
    try { setDetail(await api<Detail>(`/api/tasks/${id}`)); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
  }, []);
  const loadSettings = useCallback(async () => { setSettings(await api<SettingsData>("/api/settings")); }, []);
  // The banner is additive: a failed read must not turn the whole Panel into an error page.
  const loadFullAccess = useCallback(async () => {
    try { setFullAccessView(await getFullAccess()); }
    catch { /* keep the last known banner state */ }
  }, []);
  const loadSources = useCallback(async () => { setSources(await api<SourceView>("/api/sources")); }, []);
  const loadMachines = useCallback(async () => {
    try {
      const [machineView, incidentView] = await Promise.all([
        api<MachineView>("/api/machines"), api<IncidentView>("/api/incidents?limit=50"),
      ]);
      setMachines(machineView); setIncidents(incidentView);
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
  }, []);

  useEffect(() => {
    api<Session>("/api/auth/session").then((value) => { setCsrf(value.csrf); setSession(value); }).catch(() => setSession(null)).finally(() => setLoading(false));
    const unauthorized = () => setSession(null);
    window.addEventListener("superagent-unauthorized", unauthorized);
    return () => window.removeEventListener("superagent-unauthorized", unauthorized);
  }, []);
  useEffect(() => {
    if (!session) return;
    void loadOverview();
    void loadSettings();
    void loadSources();
    void loadMachines();
    void loadFullAccess();
    // S49 asks for live state, so the machine and incident panel refreshes on the same cadence as the
    // overview rather than being a snapshot that goes stale while the operator watches it.
    const timer = window.setInterval(() => { void loadOverview(); void loadMachines(); void loadFullAccess(); }, 2000);
    return () => window.clearInterval(timer);
  }, [session, loadOverview, loadSettings, loadSources, loadMachines, loadFullAccess]);
  useEffect(() => {
    if (!session || view !== "settings") return;
    // Keep the assistant's share of the shared budget live while the settings page is open.
    void loadSettings();
    const timer = window.setInterval(() => { void loadSettings(); }, 5000);
    return () => window.clearInterval(timer);
  }, [session, view, loadSettings]);
  useEffect(() => {
    if (!session || !selectedId) return;
    void loadDetail(selectedId);
    const timer = window.setInterval(() => { void loadDetail(selectedId); }, 1500);
    return () => window.clearInterval(timer);
  }, [session, selectedId, loadDetail]);

  const selectTask = (id: string) => { setSelectedId(id); setView("tasks"); };
  const active = overview?.tasks.find((task) => activeStates.has(task.state));
  const pendingCount = (overview?.pendingActions.length ?? 0) + (overview?.tasks.filter((task) => ["AWAITING_CONFIRMATION", "NEEDS_CLARIFICATION"].includes(task.state)).length ?? 0);

  if (loading) return <div className="boot"><LoaderCircle className="spin" size={24} /></div>;
  if (!session) return <Login onLogin={(value) => { setCsrf(value.csrf); setSession(value); }} />;

  const logout = async () => { await api("/api/auth/logout", { method: "POST" }); setSession(null); };
  const stop = async () => {
    if (!active) return;
    await api(`/api/tasks/${active.id}/cancel`, { method: "POST" });
    setStopOpen(false);
    await loadOverview();
  };

  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><Activity size={18} /></span><span>Pi SuperAgent</span></div>
      <nav aria-label="主导航">
        <NavButton icon={<LayoutDashboard size={17} />} label="概览" active={view === "overview"} onClick={() => setView("overview")} />
        <NavButton icon={<Bot size={17} />} label="哆啦A屁" active={view === "assistant"} onClick={() => setView("assistant")} />
        <NavButton icon={<ListTodo size={17} />} label="任务" active={view === "tasks"} onClick={() => setView("tasks")} />
        <NavButton icon={<Inbox size={17} />} label="消息调度" count={(overview?.router.queued ?? 0) + (overview?.inputs.filter((item) => !["ACTED", "DROPPED", "EXPIRED"].includes(item.state)).length ?? 0)} active={view === "coordination"} onClick={() => setView("coordination")} />
        <NavButton icon={<ShieldCheck size={17} />} label="待我批准" count={pendingCount} active={view === "approvals"} onClick={() => setView("approvals")} />
        <NavButton icon={<ExternalLink size={17} />} label="外部来源" count={sources?.actions.filter((item) => ["CREATE_TICKET", "CREATE_FOLLOW_UP", "DELIVER_FOLLOW_UP"].includes(item.action)).length ?? 0} active={view === "sources"} onClick={() => setView("sources")} />
        <NavButton icon={<Server size={17} />} label="机器与事故" count={(machines?.slots.filter((slot) => slot.busy).length ?? 0) + (incidents?.incidents.filter((item) => item.status === "OPEN").length ?? 0)} active={view === "machines"} onClick={() => setView("machines")} />
        <NavButton icon={<Settings size={17} />} label="设置" active={view === "settings"} onClick={() => setView("settings")} />
      </nav>
      <div className="sidebar-foot">
        <div className="identity"><span className="avatar">A</span><span><strong>{session.actor}</strong><small>本机管理员</small></span></div>
        <button className="icon-button dark" title="退出登录" aria-label="退出登录" onClick={() => void logout()}><LogOut size={17} /></button>
      </div>
    </aside>
    <main>
      <header className="topbar">
        <div><span className="status-dot" />系统运行正常<span className="separator">/</span><span className="muted">仅限本机访问</span></div>
        <div className="top-actions">
          <button className="icon-button" title="立即刷新页面数据" aria-label="刷新" onClick={() => { void loadOverview(); if (selectedId) void loadDetail(selectedId); }}><RefreshCw size={17} /></button>
          <button className="button danger-ghost" disabled={!active} title="立即停止正在执行的任务" onClick={() => setStopOpen(true)}><CircleStop size={16} />紧急停止</button>
        </div>
      </header>
      <FullAccessBanner grants={fullAccess?.grants ?? []} onChanged={loadFullAccess} onNotice={setNotice} />
      <div className="content">
        {view === "overview" && <OverviewView overview={overview} onSelect={selectTask} onNew={() => setView("tasks")} />}
        {view === "assistant" && <AssistantPage enabled={overview?.features.assistant === true} orchestratorEnabled={overview?.features.assistantOrchestrator === true} assistantHomeV2={overview?.assistantHomeV2 === true} actor={session.actor} projects={settings?.projects ?? []} onSelect={selectTask} />}
        {view === "tasks" && <TasksView overview={overview} settings={settings} selectedId={selectedId} detail={detail} onSelect={selectTask} onChanged={async () => { await loadOverview(); if (selectedId) await loadDetail(selectedId); }} onNotice={setNotice} />}
        {view === "coordination" && <CoordinationView overview={overview} onSelect={selectTask} onNotice={setNotice} onChanged={loadOverview} />}
        {view === "approvals" && <ApprovalsView overview={overview} onSelect={selectTask} onChanged={loadOverview} onNotice={setNotice} />}
        {view === "sources" && <SourcesView sources={sources} onChanged={async () => { await loadSources(); await loadOverview(); }} onNotice={setNotice} />}
        {view === "machines" && <MachinesView machines={machines} incidents={incidents} overview={overview} onSelect={selectTask} onChanged={async () => { await loadMachines(); await loadOverview(); }} onNotice={setNotice} />}
        {view === "settings" && settings && <SettingsView settings={settings} fullAccess={fullAccess} onFullAccessChanged={loadFullAccess} onChanged={loadSettings} onNotice={setNotice} />}
      </div>
    </main>
    {notice && <div className="toast" role="alert"><TriangleAlert size={17} /><span>{notice}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><X size={16} /></button></div>}
    {stopOpen && active && <div className="modal-backdrop"><div className="modal" role="dialog" aria-modal="true" aria-labelledby="stop-title"><div className="modal-icon"><CircleStop size={22} /></div><h2 id="stop-title">停止当前任务？</h2><p>将立即终止任务 {active.id} 的全部工作进程。已完成的进度会保留，但任务不会自动重新开始。</p><div className="modal-actions"><button className="button" onClick={() => setStopOpen(false)}>返回</button><button className="button danger" onClick={() => void stop()}>停止任务</button></div></div></div>}
  </div>;
}

const assistantKindLabels: Record<string, string> = { text: "回复", task_created: "已建单", follow_up: "已捎话", brief: "项目汇总", error: "出错" };
const assistantScopeLabels: Record<string, string> = { global: "全局助理", project: "项目助理" };
const assistantRefusalLabels: Record<string, string> = {
  SYSTEM_DAILY_BUDGET_EXHAUSTED: "超出每日额度", SYSTEM_WEEKLY_BUDGET_EXHAUSTED: "超出每周额度",
};

/**
 * 「哆啦A屁」. When the assistant Feature Flag is off the whole page is the one line "助理功能未开启" and no
 * chat box is rendered, and no assistant route is called. The flag is decided by App (from /api/overview);
 * the server checks it again on every assistant route except the read-only budget ledger.
 */
export function AssistantPage({ enabled, orchestratorEnabled, assistantHomeV2, actor, projects, onSelect }: { enabled: boolean; orchestratorEnabled: boolean; assistantHomeV2?: boolean; actor: string; projects: ProjectPolicy[]; onSelect: (id: string) => void }) {
  const [sessions, setSessions] = useState<AssistantSession[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [brief, setBrief] = useState<ProjectBrief | null>(null);
  const [stats, setStats] = useState<AssistantTaskStats | null>(null);
  const [plans, setPlans] = useState<AssistantPlanWithSteps[]>([]);
  const [projectId, setProjectId] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const messagesVersion = useRef(0);
  const loadVersion = useRef(0);
  const sending = useRef(false);
  const pendingRetry = useRef<{ target: string | null; content: string; key: string } | null>(null);
  // P0-061: local draft/focus/position store for this actor+project+session. Degrades to memory.
  const assistantLocalStore = useRef(createLocalStateStore(typeof window === "undefined" ? null : window.localStorage));
  const assistantLocalKey = useRef(localStateKey({ actor }));
  const effectiveProject = projectId || projects[0]?.id || "";
  const current = sessions.find((item) => item.id === sessionId) ?? null;
  const project = projects.find((item) => item.id === current?.projectId) ?? null;
  const tell = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error));

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    try {
      // The summary follows the open session: a project session summarizes its project only, a global one (or no
      // session yet) summarizes every registered project.
      const [list, summary] = await Promise.all([
        listAssistantSessions(), getProjectBrief(current?.scope === "project" ? current.projectId : null),
      ]);
      // A scope switch, a newer poll or unmount owns the page now; this response must not overwrite it.
      if (version === loadVersion.current) {
        setSessions(list.sessions); setBrief(summary.brief);
      }
    } catch (error) { if (version === loadVersion.current) tell(error); }
  }, [current?.projectId, current?.scope]);
  const loadMessages = useCallback(async (id: string) => {
    const version = messagesVersion.current;
    try {
      const next = (await listAssistantMessages(id)).messages;
      // Ignore a read started before a completed POST or session switch.
      if (version === messagesVersion.current) setMessages(next);
    } catch (error) { tell(error); }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    void load();
    // No new polling: the session list and summary follow the Panel's existing 2s cadence.
    const timer = window.setInterval(() => { void load(); }, 2000);
    return () => { window.clearInterval(timer); loadVersion.current += 1; messagesVersion.current += 1; };
  }, [enabled, load]);
  useEffect(() => {
    if (!enabled || !sessionId) return;
    void loadMessages(sessionId);
    // Messages follow the 1.5s cadence the task detail view already uses.
    const timer = window.setInterval(() => { void loadMessages(sessionId); }, 1500);
    return () => { window.clearInterval(timer); messagesVersion.current += 1; };
  }, [enabled, sessionId, loadMessages]);
  // 默认打开全局助理：进入页面时选中最近用过的全局会话。
  useEffect(() => {
    if (!sessionId && sessions.length) setSessionId(sessions.find((item) => item.scope === "global")?.id ?? sessions[0]?.id ?? null);
  }, [sessions, sessionId]);
  // P0-061: restore the unsent draft when the session changes; a cleared session restores nothing.
  useEffect(() => {
    assistantLocalKey.current = localStateKey({
      actor,
      ...(current?.scope === "project" && current.projectId ? { projectId: current.projectId } : {}),
      ...(sessionId !== null ? { sessionId } : {}),
    });
    setDraft(restoreLocalState(assistantLocalStore.current, assistantLocalKey.current).draft);
  }, [actor, sessionId, current?.scope, current?.projectId]);
  // 任务统计与计划列表：10 秒轮询一次，失败不影响聊天区（纯读，不消耗模型用量）。
  // P0-055: when the new home is mounted it owns its own polling, so the old statistics
  // polling does not run alongside it and the first screen never fires two poll sets.
  useEffect(() => {
    if (!enabled || assistantHomeV2) return;
    let active = true;
    const scopeProjectId = current?.scope === "project" ? current.projectId : null;
    const loadStatsAndPlans = async () => {
      try {
        const next = await getAssistantStats(scopeProjectId);
        if (active) setStats(next.stats);
      } catch { /* 统计只读，失败保留上次结果 */ }
      if (!orchestratorEnabled) { if (active) setPlans([]); return; }
      try {
        const next = await listAssistantPlans(scopeProjectId);
        if (active) setPlans(next.plans);
      } catch { /* 计划只读，失败保留上次结果 */ }
    };
    void loadStatsAndPlans();
    const timer = window.setInterval(() => { void loadStatsAndPlans(); }, 10000);
    return () => { active = false; window.clearInterval(timer); };
  }, [enabled, assistantHomeV2, orchestratorEnabled, current?.scope, current?.projectId]);

  if (!enabled) return <><PageTitle eyebrow="助理" title="哆啦A屁" /><div className="empty compact"><p>助理功能未开启</p><p className="muted">可在「设置 → 功能开关」里重新开启。</p></div></>;
  const open = async (nextScope: AssistantSession["scope"]) => {
    setBusy(true);
    try {
      const { session } = await openAssistantSession({ scope: nextScope, projectId: nextScope === "project" ? effectiveProject : null });
      pendingRetry.current = null;
      messagesVersion.current += 1;
      setSessionId(session.id);
      await load();
    } catch (error) { tell(error); }
    finally { setBusy(false); }
  };
  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    if (sending.current || !draft.trim()) return;
    const previous = pendingRetry.current;
    // Editing a restored draft is a new request and must not reuse its idempotency key.
    if (previous && previous.content !== draft) pendingRetry.current = null;
    const retry = pendingRetry.current;
    const content = retry?.content ?? draft;
    const idempotencyKey = retry?.key ?? `panel-${crypto.randomUUID()}`;
    const draftStorageKey = assistantLocalKey.current;
    sending.current = true;
    setBusy(true);
    try {
      // Keep the session opened by an earlier attempt: only its first POST failed, so retry that same target.
      const target = retry?.target ?? current?.id ?? (await openAssistantSession({ scope: "global" })).session.id;
      pendingRetry.current = { target, content, key: idempotencyKey };
      setDraft((value) => value === content ? "" : value);
      // Shown at once; the next message read replaces it with the copy the server stored.
      setMessages((list) => [...list, { id: `pending-${idempotencyKey}`, sessionId: target, sequence: list.length + 1, role: "user", kind: "text", content, ticketId: null, contextDigest: "", idempotencyKey, usage: null, createdAt: new Date().toISOString() }]);
      const result = await postAssistantMessage(target, { content, idempotencyKey });
      // Switch only after the POST has stored both messages: changing sessionId starts a fresh message read,
      // so switching first would let that empty response overwrite this optimistic message.
      messagesVersion.current += 1;
      setSessionId(target);
      setMessages((list) => {
        // A poll may already have replaced the optimistic row with the stored user message while the model
        // was still answering. Merge by id so the POST response cannot display that user message twice.
        const replaced = new Set([`pending-${idempotencyKey}`, result.message.id, ...(result.reply ? [result.reply.id] : [])]);
        const withoutPending = list.filter((message) => !replaced.has(message.id));
        return [...withoutPending, result.message, ...(result.reply ? [result.reply] : [])].sort((a, b) => a.sequence - b.sequence);
      });
      pendingRetry.current = null;
      // Keep the stored draft while the request is in flight. Once it succeeds, clear it only
      // if storage still contains this exact message (not newer text typed during the request).
      clearDraftIfUnchanged(assistantLocalStore.current, draftStorageKey, content);
      await load();
    } catch (error) {
      // Do not overwrite text the operator typed while the failed request was in flight.
      setDraft((value) => value === content || value === "" ? content : value);
      tell(error);
    }
    finally { sending.current = false; setBusy(false); }
  };
  const updateDraft = (value: string) => {
    if (pendingRetry.current?.content !== value) pendingRetry.current = null;
    setDraft(value);
    // P0-061: the unsent draft stays local; it never enters the API, logs or telemetry.
    updateLocalState(assistantLocalStore.current, assistantLocalKey.current, { draft: value });
  };
  const cancelPlan = async (planId: string) => {
    setBusy(true);
    try {
      await cancelAssistantPlan(planId);
      const scopeProjectId = current?.scope === "project" ? current.projectId : null;
      setPlans((await listAssistantPlans(scopeProjectId)).plans);
      setStats((await getAssistantStats(scopeProjectId)).stats);
    } catch (error) { tell(error); }
    finally { setBusy(false); }
  };
  const shown = messages.length && messages[0]?.sessionId !== sessionId ? [] : messages;
  const activeTickets = brief?.activeTickets ?? [];
  const waitingCount = (brief?.awaitingConfirmation ?? 0) + (brief?.needsClarification ?? 0);
  // The report is built from the same zero-token reads the page already polls, so opening the Panel
  // (which now lands here) shows the assistant's status without the operator sending anything first.
  const reportLines: string[] = brief ? [
    activeTickets.length
      ? `当前有 ${activeTickets.length} 张活跃工单：${activeTickets.slice(0, 5).map((ticket) => `${ticket.ticketId}（${stateLabels[ticket.state] ?? ticket.state}）`).join("、")}${activeTickets.length > 5 ? " 等" : ""}。`
      : "当前没有活跃工单。",
    waitingCount ? `有 ${waitingCount} 张工单等你确认或回答，可在左侧「待我批准」处理。` : "没有等你确认或回答的工单。",
    brief.pendingActions.length ? `有 ${brief.pendingActions.length} 个单次操作等你批准。` : "没有未决的单次操作。",
    brief.delivered.length ? `最近交付了 ${brief.delivered.length} 张工单。` : "最近还没有交付的工单。",
  ] : [];
  const planSummary = orchestratorEnabled && stats
    ? (stats.plans.active ? `有 ${stats.plans.active} 个计划正在进行（累计 ${stats.plans.total} 个，完成 ${stats.plans.completed} 个）。` : `当前没有进行中的计划（累计 ${stats.plans.total} 个）。`)
    : null;
  return <>
    <PageTitle eyebrow="全局助理可以跨项目回忆，项目助理只看一个项目" title="哆啦A屁" action={<span className="tag enabled">助理功能已开启</span>} />
    {assistantHomeV2 ? (
      <AssistantHome
        scopeKey={current?.scope === "project" && current.projectId ? `project:${current.projectId}` : "global"}
        {...(current?.scope === "project" && current.projectId ? { projectId: current.projectId } : {})}
        {...(current?.id !== undefined ? { sessionId: current.id } : {})}
        actor={actor}
        onOpenTicket={onSelect}
      />
    ) : <>
    <section className="section-block assistant-report">
      <div className="section-heading"><h2>助理汇报</h2><span className="tag enabled">常驻首页 · 自动刷新</span></div>
      <p className="section-note">打开面板就会看到这份汇报，不需要先发消息。数据都读自本机，不消耗 AI 用量。可在「设置 → 功能开关」里关闭助理。</p>
      {reportLines.length ? <ul className="assistant-report-lines">{reportLines.map((line) => <li key={line}>{line}</li>)}</ul> : <p className="muted">正在整理汇报…</p>}
      {planSummary && <p className="section-note">{planSummary}</p>}
      {stats && <p className="section-note">助理累计 {stats.tickets.total} 张工单 · 今日 {stats.assistant.callsToday} 次模型调用 · {stats.assistant.tokensToday} token。</p>}
    </section>
    <section className="metric-row">
      <Metric label="活跃工单" value={String(activeTickets.length)} detail={project ? `只看项目 ${project.name}` : "汇总全部已注册项目"} icon={<ListTodo size={18} />} />
      <Metric label="等你确认" value={String((brief?.awaitingConfirmation ?? 0) + (brief?.needsClarification ?? 0))} detail="需要你批准或回答后才会继续" icon={<ShieldCheck size={18} />} />
      <Metric label="未决操作" value={String(brief?.pendingActions.length ?? 0)} detail="助手想做的单次敏感操作" icon={<ClipboardList size={18} />} />
      <Metric label="最近交付" value={String(brief?.delivered.length ?? 0)} detail="项目汇总不消耗 AI 用量" icon={<FileCheck2 size={18} />} />
    </section>
    {stats && <section className="metric-row assistant-stats">
      <Metric label="助理工单" value={String(stats.tickets.total)} detail={`进行中 ${stats.tickets.active} · 已交付 ${stats.tickets.delivered} · 失败 ${stats.tickets.failed}`} icon={<ListTodo size={18} />} />
      <Metric label="近 7 日工单" value={String(stats.tickets.createdLast7Days)} detail={`新建 ${stats.tickets.createdLast7Days} · 交付 ${stats.tickets.deliveredLast7Days}`} icon={<FileCheck2 size={18} />} />
      <Metric label="计划" value={String(stats.plans.total)} detail={`进行中 ${stats.plans.active} · 完成 ${stats.plans.completed} · 失败 ${stats.plans.failed} · 取消 ${stats.plans.cancelled}`} icon={<ClipboardList size={18} />} />
      <Metric label="今日用量" value={String(stats.assistant.tokensToday)} detail={`${stats.assistant.callsToday} 次调用 · 近 7 日调用 ${stats.assistant.callsLast7Days} · tokens ${stats.assistant.tokensLast7Days}`} icon={<ShieldCheck size={18} />} />
    </section>}
    </>}
    <div className="tasks-layout">
      <section className="task-list">
        <div className="section-heading"><h2>会话列表</h2><span>{sessions.length} 个</span></div>
        <label>项目<select value={effectiveProject} disabled={!projects.length} onChange={(event) => setProjectId(event.target.value)}><option value="">选择项目</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <div className="assistant-new">
          <button className="button primary" title="开一个可以跨项目回忆的全局会话" disabled={busy} onClick={() => void open("global")}><Play size={15} />新建全局会话</button>
          <button className="button" title="开一个只看所选项目的会话" disabled={busy || !effectiveProject} onClick={() => void open("project")}><FolderGit2 size={15} />新建项目会话</button>
        </div>
        {sessions.map((item) => <button key={item.id} className={`task-row ${sessionId === item.id ? "selected" : ""}`} disabled={busy} onClick={() => { messagesVersion.current += 1; setSessionId(item.id); }}><span><strong>{item.title || "新会话"}</strong><small className="mono">{assistantScopeLabels[item.scope]}{item.projectId ? ` · ${item.projectId}` : ""}</small></span><p>{new Date(item.updatedAt).toLocaleString("zh-CN")}</p></button>)}
        {!sessions.length && <div className="empty compact"><p>还没有会话，直接在右边输入一句话即可开始</p></div>}
      </section>
      <section className="task-main"><div className="assistant-main">
        {activeTickets.length > 0 && <div className="assistant-chips">{activeTickets.map((ticket) => <button className="ticket-chip" key={ticket.ticketId} title={`${ticket.title} · 点击打开这张工单`} onClick={() => onSelect(ticket.ticketId)}><ListTodo size={14} />{ticket.ticketId}<small>{stateLabels[ticket.state] ?? ticket.state}</small></button>)}</div>}
        <div className="assistant-head"><span><strong>{current?.title || "全局助理"}</strong><small>{current ? `${assistantScopeLabels[current.scope]}${project ? ` · ${project.name}` : ""} · ${current.state === "ACTIVE" ? "进行中" : "已结束"}` : "输入第一句话时会新建一个全局会话"}</small></span></div>
        <div className="assistant-messages" role="log" aria-label="助理对话记录" aria-live="polite">
          {shown.map((message) => <div className={`assistant-message ${message.role}`} key={message.id}>
            <small>{message.role === "user" ? "我" : message.role === "assistant" ? "助理" : "系统"} · {assistantKindLabels[message.kind] ?? message.kind} · {new Date(message.createdAt).toLocaleTimeString("zh-CN")}</small>
            <p>{message.content}</p>
            {message.ticketId && <button className="ticket-chip" title="打开这张工单的详情" onClick={() => onSelect(message.ticketId!)}><ListTodo size={14} />工单 {message.ticketId}</button>}
          </div>)}
          {!shown.length && <p className="muted">还没有消息</p>}
        </div>
        {current?.state === "CLOSED" ? <div className="detail-section"><p className="section-note">这个会话已结束，不能再发消息。要继续请新建一个会话。</p></div> : <div className="detail-section"><form className="inline-form follow-up-form" onSubmit={(event) => void send(event)}><textarea rows={3} maxLength={4000} value={draft} placeholder="直接输入你的问题；也可以用 /task <项目代号> <需求> 建单、/plan <项目代号> <目标> 生成计划，或用 /brief 查看项目汇总" onChange={(event) => updateDraft(event.target.value)} /><button className="button primary" title="发送后助理才会开始处理" disabled={busy || !draft.trim()}>{busy ? <LoaderCircle className="spin" size={16} /> : <Inbox size={16} />}发送</button></form></div>}
      </div></section>
    </div>
    <section className="section-block assistant-plans">
      <div className="section-heading"><h2>计划</h2><span>{orchestratorEnabled ? `${plans.length} 个` : "编排功能未开启"}</span></div>
      {!orchestratorEnabled && <p className="section-note">助理编排开关（assistantOrchestrator）未开启，计划列表不可用。在设置里开启后，用 /plan &lt;项目编号&gt; &lt;目标&gt; 生成计划。</p>}
      {orchestratorEnabled && plans.length === 0 && <div className="empty compact"><p>还没有计划，在会话里用 /plan &lt;项目编号&gt; &lt;目标&gt; 生成。</p></div>}
      {orchestratorEnabled && plans.slice(0, 10).map((plan) => <div className="assistant-plan" key={plan.id}>
        <div className="assistant-plan-head">
          <span><strong>{plan.title}</strong><small className="mono">{plan.id} · 项目 {plan.projectId} · {plan.status}</small></span>
          {plan.status === "ACTIVE" && <button className="button danger-ghost" disabled={busy} onClick={() => void cancelPlan(plan.id)}>取消计划</button>}
        </div>
        {plan.summary && <p className="section-note">{plan.summary}</p>}
        <ol className="assistant-plan-steps">
          {plan.steps.map((step) => <li key={step.id}>
            <span>{step.seq}. {step.title} <small>[{step.status}]</small></span>
            {step.ticketId && <button className="ticket-chip" title="打开这张工单的详情" onClick={() => onSelect(step.ticketId!)}><ListTodo size={14} />{step.ticketId}</button>}
          </li>)}
        </ol>
      </div>)}
    </section>
    {notice && <div className="alert assistant-notice" role="alert"><TriangleAlert size={17} /><span>{notice}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><X size={16} /></button></div>}
  </>;
}

/**
 * Settings page: what the assistant has spent of the shared system budget, and the budget ledger records -
 * refused reservations and calls whose usage never arrived.
 *
 * The assistant has no limits of its own: its usage is booked against the shared system budget (contracts
 * index.ts line 395), so the bar and the caps below are the shared dailyLimit / weeklyLimit.
 */
function AssistantBudgetSection({ settings }: { settings: SettingsData }) {
  const [ledger, setLedger] = useState<AssistantLedger | null>(null);
  const enabled = settings.features.assistant === true;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    // Read-only. A failed read keeps the last records rather than failing the settings page.
    const loadLedger = () => { void getAssistantLedger().then((next) => { if (active) setLedger(next); }).catch(() => {}); };
    loadLedger();
    const timer = window.setInterval(loadLedger, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [enabled]);
  const usage = settings.systemBudget.usage.assistant;
  const limits = settings.systemBudget.settings;
  // Only the assistant's own records; refusals of other categories and of single tasks are not shown here.
  const refusals = (ledger?.refusals ?? []).filter((entry) => entry.category === "assistant");
  const uncaptured = (ledger?.uncapturedCalls ?? []).filter((entry) => entry.category === "assistant");
  const truncated = (ledger?.journalTruncated.refusals ?? 0) >= 64 || (ledger?.journalTruncated.caps ?? 0) >= 64;
  return <section className="section-block assistant-ledger">
    <div className="section-heading"><h2>助理用量</h2><span className={`tag ${enabled ? "enabled" : "off"}`}>{enabled ? "助理功能已开启" : "助理功能未开启"}</span></div>
    <p className="section-note">助理的用量算在全系统共用的额度里，和其它功能共用每日、每周上限（按 UTC 时间自动重置）。下面是其中由助理产生的部分。</p>
    <div className="budget-track"><div style={{ width: `${Math.min(100, ((usage.daily.used + usage.daily.reserved) / Math.max(1, limits.dailyLimit)) * 100)}%` }} /></div>
    <div className="usage-grid"><span>助理今日已用<strong>{usage.daily.used.toLocaleString()}</strong></span><span>助理今日预留<strong>{usage.daily.reserved.toLocaleString()}</strong></span><span>助理本周已用<strong>{usage.weekly.used.toLocaleString()}</strong></span><span>助理本周预留<strong>{usage.weekly.reserved.toLocaleString()}</strong></span><span>共用每日上限<strong>{limits.dailyLimit.toLocaleString()}</strong></span><span>共用每周上限<strong>{limits.weeklyLimit.toLocaleString()}</strong></span></div>
    <h3>额度被拒绝的记录</h3>
    {!enabled ? <p className="muted">助理功能未开启，没有可显示的记录</p> : refusals.length ? refusals.map((entry, index) => <div className="queue-row" key={`${entry.at}-${index}`}><span><strong>{(entry.reason != null && assistantRefusalLabels[entry.reason]) || entry.reason || "额度不足"}</strong><small>{entry.at ? new Date(entry.at).toLocaleString("zh-CN") : "时间未知"}</small></span><p>{entry.amount != null ? `申请 ${entry.amount.toLocaleString()} token 被拒绝。` : ""}{entry.arithmetic ?? "没有留下当时的额度快照"}</p></div>) : <p className="muted">没有额度被拒绝的记录</p>}
    <h3>用量缺失的记录（回答被截断）</h3>
    {!enabled ? <p className="muted">助理功能未开启，没有可显示的记录</p> : uncaptured.length ? uncaptured.map((entry, index) => <div className="queue-row" key={`${entry.requestId}-${index}`}><span><strong>用量缺失</strong><small>{entry.capReason ?? "回答被截断"} · {new Date(entry.at).toLocaleString("zh-CN")}</small></span><p>这次调用没有拿到用量数据，没有估算 token 数 · 观察到 {entry.charactersObserved ?? 0} 个字符</p></div>) : <p className="muted">没有用量缺失的记录</p>}
    <p className="section-note">{truncated ? "记录已达到 64 条的上限，更早的记录已被丢弃。" : "每种记录最多保留最近 64 条。"}</p>
  </section>;
}

function Login({ onLogin }: { onLogin: (session: Session) => void }) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    try { onLogin(await api<Session>("/api/auth/login", { method: "POST", body: { secret } })); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <main className="login-page"><form className="login" onSubmit={(event) => void submit(event)}><div className="login-brand"><Activity size={25} /><h1>Pi SuperAgent</h1></div><p>本机管理控制台 · 只有这台电脑能访问</p><label htmlFor="secret">管理口令</label><div className="secret-input"><LockKeyhole size={17} /><input id="secret" type="password" autoFocus autoComplete="current-password" value={secret} onChange={(event) => setSecret(event.target.value)} /></div><p className="hint">口令在部署系统时生成，保存在服务器的 bootstrap.secret 文件里。</p>{error && <div className="form-error">{error}</div>}<button className="button primary full" disabled={!secret || busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <LockKeyhole size={16} />}登录</button></form></main>;
}

function NavButton({ icon, label, active, count, onClick }: { icon: React.ReactNode; label: string; active: boolean; count?: number; onClick: () => void }) {
  return <button className={`nav-button ${active ? "active" : ""}`} title={label} aria-label={label} onClick={onClick}>{icon}<span>{label}</span>{Boolean(count) && <span className="nav-count">{count}</span>}</button>;
}

function PageTitle({ eyebrow, title, action }: { eyebrow: string; title: string; action?: React.ReactNode }) {
  return <div className="page-title"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1></div>{action}</div>;
}

function StateBadge({ state }: { state: string }) {
  const tone = ["DELIVERED", "COMPLETED", "SUCCEEDED", "ACTED", "PASS"].includes(state) ? "success" : ["FAILED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED", "CANCELLED", "DELIVERY_FAILED", "FAIL"].includes(state) ? "danger" : activeStates.has(state) || ["STARTING", "WAITING_CHILD", "QUEUED", "PROCESSING", "ACTIVE"].includes(state) ? "working" : "neutral";
  return <span className={`state ${tone}`}><span />{stateLabels[state] ?? state}</span>;
}

function OverviewView({ overview, onSelect, onNew }: { overview: Overview | null; onSelect: (id: string) => void; onNew: () => void }) {
  const active = overview?.tasks.find((task) => activeStates.has(task.state));
  const queued = overview?.tasks.filter((task) => task.state === "QUEUED") ?? [];
  const recent = overview?.tasks.slice(0, 7) ?? [];
  return <><PageTitle eyebrow="一眼看清系统现在的状态" title="运行概览" action={<button className="button primary" title="给 AI 助手安排一个新任务" onClick={onNew}><Play size={16} />新建任务</button>} />
    <section className="metric-row"><Metric label="正在执行" value={active ? "1" : "0"} detail={active?.id ?? "现在没有任务在跑"} icon={<Activity size={18} />} /><Metric label="排队等待" value={String(queued.length)} detail={`已占 ${queued.length} / ${overview?.limits.maxQueued ?? 3} 个位置`} icon={<ClipboardList size={18} />} /><Metric label="待我批准" value={String(overview?.pendingActions.length ?? 0)} detail="需要你点头才能继续的操作" icon={<ShieldCheck size={18} />} /><Metric label="今日 AI 用量" value={`${(overview?.systemUsage.daily.used ?? 0).toLocaleString()}`} detail={`每日上限 ${(overview?.systemUsage.daily.limit ?? 0).toLocaleString()}（token 计费单位）`} icon={<FileCheck2 size={18} />} /></section>
    {active && <section className="active-band"><div><span className="eyebrow">正在执行的任务</span><button className="task-link" onClick={() => onSelect(active.id)}>{active.id}</button><p>{active.requestText}</p></div><StateBadge state={active.state} /></section>}
    <section className="section-block"><div className="section-heading"><h2>最近任务</h2><span>共 {overview?.tasks.length ?? 0} 项 · 点击任意一行查看详情</span></div><TaskTable tasks={recent} onSelect={onSelect} empty="还没有任务，点右上角「新建任务」开始" /></section></>;
}

function CoordinationView({ overview, onSelect, onNotice, onChanged }: { overview: Overview | null; onSelect: (id: string) => void; onNotice: (value: string) => void; onChanged: () => Promise<void> }) {
  const [router, setRouter] = useState<RouterView | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setRouter(await api<RouterView>("/api/router")); }
    catch (error) { onNotice(error instanceof Error ? error.message : String(error)); }
  }, [onNotice]);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, 2000);
    return () => window.clearInterval(timer);
  }, [load]);
  const toggle = async () => {
    if (!router) return;
    setBusy(true);
    try {
      await api("/api/router/pause", { method: "POST", body: { paused: router.session.state === "ACTIVE" } });
      await Promise.all([load(), onChanged()]);
    } catch (error) { onNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const mailbox = overview?.inputs ?? [];
  const pendingInputs = mailbox.filter((item) => !["ACTED", "DROPPED", "EXPIRED"].includes(item.state));
  return <><PageTitle eyebrow="系统内部的消息往来与用量，一般无需操作" title="消息调度" action={<button className="button" title={router?.session.state === "ACTIVE" ? "暂停后系统不再自动分派新消息，已在跑的任务不受影响" : "恢复系统自动分派消息"} disabled={!router || busy} onClick={() => void toggle()}>{busy ? <LoaderCircle className="spin" size={16} /> : router?.session.state === "ACTIVE" ? <CircleStop size={16} /> : <Play size={16} />}{router?.session.state === "ACTIVE" ? "暂停自动调度" : "恢复自动调度"}</button>} />
    <section className="metric-row">
      <Metric label="自动调度" value={router ? (router.session.state === "ACTIVE" ? "运行中" : "已暂停") : "-"} detail={`已处理到第 ${router?.session.cursor ?? 0} 条消息`} icon={<Route size={18} />} />
      <Metric label="待处理消息" value={String(overview?.router.queued ?? 0)} detail={`正在处理 ${overview?.router.processing ?? 0} 条`} icon={<ClipboardList size={18} />} />
      <Metric label="待送达的捎话" value={String(pendingInputs.length)} detail={`历史共 ${mailbox.length} 条`} icon={<Inbox size={18} />} />
      <Metric label="待批准外发" value={String(overview?.outbox.filter((item) => ["PENDING", "APPROVED", "UNKNOWN"].includes(item.state)).length ?? 0)} detail="对外发送前需人工批准" icon={<ShieldCheck size={18} />} />
    </section>
    <section className="section-block"><div className="section-heading"><h2>会话列表</h2><span>共 {overview?.threads.length ?? 0} 个 · 每个任务对应一个会话</span></div>
      {overview?.threads.length ? <div className="table-wrap"><table><thead><tr><th>会话</th><th>关联任务</th><th>来源</th><th>状态</th><th>更新时间</th></tr></thead><tbody>{overview.threads.map((thread) => <tr key={thread.id} onClick={() => onSelect(thread.ticketId)} tabIndex={0} onKeyDown={(event) => { if (event.key === "Enter") onSelect(thread.ticketId); }}><td><strong>{thread.id.slice(0, 18)}</strong><small>{thread.title}</small></td><td className="mono">{thread.ticketId}</td><td>{thread.sourceKind === "local_panel" ? "本机面板" : thread.sourceKind}</td><td><StateBadge state={thread.state} /></td><td>{new Date(thread.updatedAt).toLocaleString("zh-CN")}</td></tr>)}</tbody></table></div> : <div className="empty compact"><p>还没有会话</p></div>}
    </section>
    <div className="two-columns coordination-columns">
      <section className="section-block"><div className="section-heading"><h2>收到的捎话</h2><span>{pendingInputs.length} 条待处理</span></div>
        <p className="section-note">你或其他渠道发给任务的消息，助手读到后会照着办。</p>
        {mailbox.length ? mailbox.slice(0, 40).map((input) => <div className="queue-row" key={input.id}><span><strong>{stateLabels[input.state] ?? input.state}</strong><small>{input.ticketId} · 优先级 {input.priority} · 第 {input.deliveryAttempt} 次投递</small></span><p>{input.body.slice(0, 180)}</p></div>) : <div className="empty compact"><p>还没有捎话</p></div>}
      </section>
      <section className="section-block"><div className="section-heading"><h2>待外发消息</h2><span>{overview?.outbox.length ?? 0} 条</span></div>
        <p className="section-note">系统想对外发送的内容（如回复评论），批准前不会发出。</p>
        {overview?.outbox.length ? overview.outbox.slice(0, 30).map((message) => <div className="queue-row" key={message.id}><span><strong>{stateLabels[message.state] ?? message.state}</strong><small>{message.actionKind} · 已尝试 {message.attempts} 次</small></span><code title="内容指纹，用于防篡改">{message.payloadDigest.slice(0, 20)}</code></div>) : <div className="empty compact"><p>没有待外发的内容</p></div>}
      </section>
    </div>
    <section className="section-block"><div className="section-heading"><h2>全系统 AI 用量限额</h2><span>每天 / 每周自动重置（按 UTC 时间）</span></div><div className="budget-track"><div style={{ width: `${Math.min(100, ((overview?.systemUsage.daily.used ?? 0) / Math.max(1, overview?.systemUsage.daily.limit ?? 1)) * 100)}%` }} /></div><div className="usage-grid"><span>今日已用<strong>{(overview?.systemUsage.daily.used ?? 0).toLocaleString()}</strong></span><span>今日预留<strong>{(overview?.systemUsage.daily.reserved ?? 0).toLocaleString()}</strong></span><span>本周已用<strong>{(overview?.systemUsage.weekly.used ?? 0).toLocaleString()}</strong></span><span>每日上限<strong>{(overview?.systemUsage.daily.limit ?? 0).toLocaleString()}</strong></span><span>每周上限<strong>{(overview?.systemUsage.weekly.limit ?? 0).toLocaleString()}</strong></span></div></section>
    <section className="section-block"><div className="section-heading"><h2>功能开关</h2><span>协议 {overview?.protocolVersion}</span></div><p className="section-note">绿色 = 已开启，灰色 = 未开启。鼠标停在标签上可以看到每个功能的说明。</p><FeatureTags features={overview?.features ?? {}} /></section>
  </>;
}

function Metric({ label, value, detail, icon }: { label: string; value: string; detail: string; icon: React.ReactNode }) {
  return <div className="metric"><div className="metric-label">{icon}{label}</div><strong>{value}</strong><span>{detail}</span></div>;
}

function TaskTable({ tasks, onSelect, empty }: { tasks: Overview["tasks"]; onSelect: (id: string) => void; empty: string }) {
  if (!tasks.length) return <div className="empty"><ListTodo size={25} /><p>{empty}</p></div>;
  return <div className="table-wrap"><table><thead><tr><th>任务编号</th><th>要做什么</th><th>状态</th><th>AI 用量</th><th>更新时间</th></tr></thead><tbody>{tasks.map((task) => <tr key={task.id} onClick={() => onSelect(task.id)} tabIndex={0} onKeyDown={(event) => { if (event.key === "Enter") onSelect(task.id); }}><td><button className="task-link">{task.id}</button><small>{task.projectId}</small></td><td className="request-cell">{task.requestText}</td><td><StateBadge state={task.state} /></td><td className="mono">{task.usage.tokens.total.toLocaleString()}</td><td>{new Date(task.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</td></tr>)}</tbody></table></div>;
}

function TasksView({ overview, settings, selectedId, detail, onSelect, onChanged, onNotice }: { overview: Overview | null; settings: SettingsData | null; selectedId: string | null; detail: Detail | null; onSelect: (id: string) => void; onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const [projectId, setProjectId] = useState("");
  const [requestText, setRequestText] = useState("");
  const [creating, setCreating] = useState(false);
  const effectiveProject = projectId || settings?.projects[0]?.id || "";
  const create = async (event: React.FormEvent) => {
    event.preventDefault(); setCreating(true);
    try { const result = await api<{ ticket: TicketDetail }>("/api/tasks", { method: "POST", body: { projectId: effectiveProject, requestText } }); setRequestText(""); onSelect(result.ticket.id); await onChanged(); }
    catch (error) { onNotice(error instanceof Error ? error.message : String(error)); }
    finally { setCreating(false); }
  };
  return <><PageTitle eyebrow="给 AI 助手安排工作，并跟踪每一步进展" title="任务" /><div className="tasks-layout"><section className="task-list"><div className="section-heading"><h2>全部任务</h2><span>{overview?.tasks.length ?? 0} 项</span></div>{overview?.tasks.map((task) => <button key={task.id} className={`task-row ${selectedId === task.id ? "selected" : ""}`} onClick={() => onSelect(task.id)}><span><strong>{task.id}</strong><StateBadge state={task.state} /></span><p>{task.requestText}</p></button>)}{!overview?.tasks.length && <div className="empty compact"><p>没有任务记录</p></div>}</section><div className="task-main">{selectedId && detail?.ticket.id === selectedId ? <TaskDetailView detail={detail} projects={settings?.projects ?? []} onChanged={onChanged} onNotice={onNotice} /> : <form className="new-task" onSubmit={(event) => void create(event)}><div className="section-heading"><h2>新建任务</h2></div><p className="section-note">提交后 AI 会先分析并给出执行计划，你确认之后才会真正动手改代码。</p><label>项目<select value={effectiveProject} onChange={(event) => setProjectId(event.target.value)} disabled={!settings?.projects.length}><option value="">选择项目</option>{settings?.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label><label>需求<textarea rows={7} minLength={8} maxLength={4000} placeholder="用一句话说清楚要做什么、怎样才算完成。例如：给计算器加一个减法功能，并补上测试。" value={requestText} onChange={(event) => setRequestText(event.target.value)} /></label><div className="form-footer"><span>{requestText.length} / 4000 字</span><button className="button primary" title="先让 AI 分析并给出计划，你确认后才开工" disabled={creating || !effectiveProject || requestText.trim().length < 8}>{creating ? <LoaderCircle className="spin" size={16} /> : <Play size={16} />}提交分析</button></div></form>}</div></div></>;
}

function TaskDetailView({ detail, projects, onChanged, onNotice }: { detail: Detail; projects: ProjectPolicy[]; onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const { ticket } = detail;
  const [proposal, setProposal] = useState<TaskProposal | null>(ticket.proposal);
  const [answer, setAnswer] = useState("");
  const [followUp, setFollowUp] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setProposal(ticket.proposal); }, [ticket.id, ticket.updatedAt]);
  const project = projects.find((item) => item.id === ticket.projectId);
  const act = async (action: () => Promise<unknown>) => { setBusy(true); try { await action(); await onChanged(); } catch (error) { onNotice(error instanceof Error ? error.message : String(error)); } finally { setBusy(false); } };
  const update = (patch: Partial<TaskProposal>) => { if (proposal) setProposal({ ...proposal, ...patch }); };
  return <div className="detail"><div className="detail-head"><div><div className="detail-id">{ticket.id}<StateBadge state={ticket.state} /></div><p>{ticket.requestText}</p></div>{activeStates.has(ticket.state) && <button className="button danger-ghost" title="立即停止这个任务" disabled={busy} onClick={() => void act(() => api(`/api/tasks/${ticket.id}/cancel`, { method: "POST" }))}><CircleStop size={16} />停止</button>}</div>
    {ticket.failureReason && <div className="alert"><TriangleAlert size={17} /><span>{ticket.failureReason}</span></div>}
    {ticket.state === "INTERRUPTED" && <section className="detail-section"><p className="section-note">任务因重启等原因中断了。点下面的按钮，系统会先核对现场再继续。</p><button className="button primary" disabled={busy} onClick={() => void act(() => api(`/api/tasks/${ticket.id}/resume`, { method: "POST" }))}><RefreshCw size={16} />检查并恢复任务</button></section>}
    <section className="detail-section"><div className="section-heading"><h2>用量与限额</h2><span className="mono">已用 {ticket.usage.tokens.total.toLocaleString()} / 上限 200,000 token</span></div><div className="budget-track"><div style={{ width: `${Math.min(100, ticket.usage.tokens.total / 2000)}%` }} /></div><div className="usage-grid"><span>AI 读取<strong>{ticket.usage.tokens.input.toLocaleString()}</strong></span><span>AI 生成<strong>{ticket.usage.tokens.output.toLocaleString()}</strong></span><span>缓存命中<strong>{ticket.usage.tokens.cacheRead.toLocaleString()}</strong></span><span>缓存写入<strong>{ticket.usage.tokens.cacheWrite.toLocaleString()}</strong></span><span>工作时间<strong>{Math.floor(ticket.usage.activeMs / 60000)} 分钟</strong></span></div></section>
    <section className="detail-section"><div className="section-heading"><h2>给任务捎话</h2><span>{detail.inputs.length} 条</span></div>{ticket.state === "RUNNING" && <div className="inline-form follow-up-form"><textarea rows={3} maxLength={12000} value={followUp} onChange={(event) => setFollowUp(event.target.value)} placeholder="任务执行中可以随时补充要求或信息，助手会收到并照办" /><button className="button primary" disabled={!followUp.trim() || busy} onClick={() => void act(async () => { await api(`/api/tasks/${ticket.id}/inputs`, { method: "POST", body: { body: followUp, priority: 90 } }); setFollowUp(""); })}><Inbox size={16} />发送</button></div>}<div className="mailbox-list">{detail.inputs.map((input) => <div className="mailbox-item" key={input.id}><span className={`mail-state ${input.state.toLowerCase()}`}>{stateLabels[input.state] ?? input.state}</span><p>{input.body}</p><small>优先级 {input.priority} · 第 {input.deliveryAttempt} 次投递 · {new Date(input.updatedAt).toLocaleString("zh-CN")}</small></div>)}{!detail.inputs.length && <p className="muted">还没有捎话记录</p>}</div></section>
    {ticket.state === "NEEDS_CLARIFICATION" && <section className="detail-section"><h2>助手有问题要问你</h2><ul className="question-list">{ticket.proposal?.ambiguities.map((question) => <li key={question}>{question}</li>)}</ul><div className="inline-form"><input value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="输入你的回答" /><button className="button primary" disabled={!answer || busy} onClick={() => void act(async () => { await api(`/api/tasks/${ticket.id}/clarify`, { method: "POST", body: { answer } }); setAnswer(""); })}>回答助手</button></div></section>}
    {proposal && <section className="detail-section"><div className="section-heading"><h2>执行计划</h2>{ticket.state === "AWAITING_CONFIRMATION" && <button className="button primary" title="确认这份计划，任务开始排队执行" disabled={busy} onClick={() => void act(() => api(`/api/tasks/${ticket.id}/approve`, { method: "POST", body: proposal }))}><Check size={16} />确认并排入队列</button>}</div>{ticket.state === "AWAITING_CONFIRMATION" && <p className="section-note">这是 AI 给出的计划，可以直接修改。你点「确认并排入队列」之后才会开工。</p>}<label>目标<textarea rows={3} value={proposal.goal} readOnly={ticket.state !== "AWAITING_CONFIRMATION"} onChange={(event) => update({ goal: event.target.value })} /></label><div className="two-columns"><div><h3>允许改动的文件夹</h3>{project?.allowedRoots.map((root) => <label className="check-row" key={root}><input type="checkbox" disabled={ticket.state !== "AWAITING_CONFIRMATION"} checked={proposal.allowedRoots.includes(root)} onChange={(event) => update({ allowedRoots: event.target.checked ? [...proposal.allowedRoots, root] : proposal.allowedRoots.filter((item) => item !== root) })} />{root}</label>)}</div><div><h3>完成前要跑的检查</h3>{project?.commands.map((command) => <label className="check-row" key={command.id}><input type="checkbox" disabled={ticket.state !== "AWAITING_CONFIRMATION"} checked={proposal.commandIds.includes(command.id)} onChange={(event) => update({ commandIds: event.target.checked ? [...proposal.commandIds, command.id] : proposal.commandIds.filter((item) => item !== command.id) })} /><span>{command.label}<small className="mono">{command.executable} {command.args.join(" ")}</small></span></label>)}</div></div><h3>怎样才算完成（验收标准）</h3><div className="acceptance-editor">{proposal.acceptance.map((item, index) => <div key={item.id}><span className="mono">{item.id}</span><input value={item.text} readOnly={ticket.state !== "AWAITING_CONFIRMATION"} onChange={(event) => { const acceptance = [...proposal.acceptance]; acceptance[index] = { ...item, text: event.target.value }; update({ acceptance }); }} /></div>)}</div></section>}
    {ticket.approvalHash && <section className="detail-section compact-section"><h2>防篡改指纹</h2><p className="section-note">系统给你的批准和代码起点拍下的「指纹」，任何改动都会导致指纹对不上，任务会被拦下。</p><dl className="hash-list"><div><dt>批准指纹</dt><dd>{ticket.approvalHash}</dd></div><div><dt>约定指纹</dt><dd>{ticket.contractHash}</dd></div><div><dt>起始代码版本</dt><dd>{ticket.baseCommit}</dd></div></dl></section>}
    <section className="detail-section"><div className="section-heading"><h2>交付前检查结果</h2><span>{detail.checkRuns.length} 项</span></div>{detail.checkRuns.length ? detail.checkRuns.map((run) => <div className="check-row-result" key={run.id}><span className={`check-icon ${run.status === "PASS" ? "pass" : "fail"}`}>{run.status === "PASS" ? <CheckCircle2 size={17} /> : <TriangleAlert size={17} />}</span><span><strong>{run.commandId}</strong><small>{stateLabels[run.status] ?? run.status} · 退出码 {run.exitCode ?? "-"}</small></span><code title="检查时的代码版本">{run.finalHead.slice(0, 12)}</code></div>) : <p className="muted">还没有检查记录</p>}</section>
    {(detail.changedFiles.length > 0 || detail.evidence.length > 0) && <section className="detail-section"><div className="section-heading"><h2>交付证明</h2><span>{detail.evidence.length} 个文件</span></div>{detail.changedFiles.length > 0 && <div className="changed-files">{detail.changedFiles.map((file) => <code key={file}>{file}</code>)}</div>}{detail.evidence.map((item) => <div className="evidence-line" key={item.id}><FileCheck2 size={15} /><a href={`/api/tasks/${ticket.id}/evidence/${item.id}`} target="_blank" rel="noreferrer">{item.path}</a><span className={item.valid ? "evidence-valid" : "evidence-invalid"}>{item.valid ? "有效" : "已失效"}</span></div>)}</section>}
    {detail.reviewReport && <section className="detail-section"><h2>复核报告（第二位 AI 独立检查）</h2><StateBadge state={detail.reviewReport.overall} />{detail.reviewReport.acceptance.map((item) => <div className="review-line" key={item.id}><strong>{item.id}</strong><span>{stateLabels[item.status] ?? item.status}</span><p>{item.reason}</p></div>)}{detail.reviewReport.issues.map((issue, index) => <div className="alert" key={index}>{severityLabels[issue.severity] ?? issue.severity}：{issue.detail}</div>)}</section>}
    <AgentTreeSection detail={detail} busy={busy} act={act} />
    <section className="detail-section"><div className="section-heading"><h2>运行日志</h2><span>{detail.events.length} 条</span></div><div className="event-log">{[...detail.events].reverse().map((event) => <div key={event.seq}><span className={`event-level ${event.level}`} /><time>{new Date(event.createdAt).toLocaleTimeString("zh-CN")}</time><span><strong>{event.type}</strong><p>{event.message}</p></span></div>)}</div></section>
    <WhyTraceSection ticketId={ticket.id} onNotice={onNotice} />
  </div>;
}

function AgentTreeSection({ detail, busy, act }: { detail: Detail; busy: boolean; act: (action: () => Promise<unknown>) => Promise<void> }) {
  if (!detail.agentNodes.length && !detail.backgroundJobs.length && !detail.teamPlans.length) return null;
  const terminal = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
  return <section className="detail-section">
    <div className="section-heading"><h2>团队计划与助手分工</h2><span>{detail.teamPlans.length} 个计划 · {detail.agentNodes.length} 个助手 · {detail.backgroundJobs.length} 个后台任务</span></div>
    {detail.teamPlans.map((plan) => <div className="team-plan" key={plan.id}>
      <div className="team-plan-head">
        <Route size={17} />
        <div><strong>Pi Lead 团队计划 v{plan.version}</strong><small>返工 {plan.repairRound}/{plan.maxRepairRounds} · 计划指纹 {plan.planDigest.slice(0, 16)}</small></div>
        <StateBadge state={plan.state} />
      </div>
      <p>{plan.goal}</p>
      <div className="team-step-list">
        {plan.steps.map((step) => {
          const run = [...detail.executorRuns].reverse().find((item) => item.stepId === step.id && item.attempt === step.attempt);
          return <div className="team-step-row" key={step.id}>
            <span className="team-step-order">{step.ordinal + 1}</span>
            <div>
              <strong>{step.name}{step.required ? "" : " · 可选"}</strong>
              <small>{step.executor} · {run?.profile.resolvedModelId ?? step.profile.resolvedModelId} · {run?.profile.effectiveReasoning ?? step.profile.effectiveReasoning} · {step.mode === "read_only" ? "只读" : "限定写入"} · 第 {step.attempt}/{step.maxAttempts} 次</small>
              <small>{step.dependsOn.length ? `前置：${step.dependsOn.join(" → ")}` : "无前置依赖"}{step.candidateDigest ? ` · 候选 ${step.candidateDigest.slice(0, 12)}` : ""}</small>
            </div>
            <StateBadge state={step.state} />
          </div>;
        })}
      </div>
    </div>)}
    {detail.agentNodes.length > 0 && <div className="agent-tree">
      {detail.agentNodes.map((agent) => <div className="agent-node-row" key={agent.id} style={{ paddingLeft: `${12 + agent.depth * 22}px` }}>
        <Bot size={16} />
        <div><strong>{agent.role === "coordinator" ? "Pi Lead · 协调器" : agent.depth === 0 ? "主助手" : `子助手（第 ${agent.depth} 层）`}</strong><small>工位 {agent.workerSlot} · {agent.executor} · {agent.profile?.resolvedModelId ?? agent.profileId ?? "未绑定模型"} · {agent.mode === "read_only" ? "自身只读" : "可修改"}{agent.role === "coordinator" ? " · 可按计划委派限定写入" : ""} · {agent.goal}</small></div>
        <StateBadge state={agent.state} />
        {!terminal.has(agent.state) && <button className="button danger-ghost" title="只取消这个助手，不影响其他助手" disabled={busy} onClick={() => void act(() => api(`/api/agents/${agent.id}/cancel`, { method: "POST", body: { reason: "Cancelled from Agent tree." } }))}><CircleStop size={15} />取消</button>}
        {agent.state === "INTERRUPTED" && <button className="button" title="核对现场后恢复这个助手" disabled={busy} onClick={() => void act(() => api(`/api/agents/${agent.id}/reconcile`, { method: "POST" }))}><RefreshCw size={15} />检查并恢复</button>}
      </div>)}
    </div>}
    {detail.backgroundJobs.length > 0 && <div className="job-list">{detail.backgroundJobs.map((job) => <div className="job-row" key={job.id}>
      <div><strong>{job.commandId}</strong><small>工位 {job.workerSlot} · 进程号 {job.pid ?? "-"} · 退出码 {job.exitCode ?? "-"}</small></div>
      <StateBadge state={job.state} />
      <code title="日志指纹，用于防篡改">{job.logSha256?.slice(0, 16) ?? job.id.slice(0, 16)}</code>
      {["QUEUED", "RUNNING"].includes(job.state) && <button className="button danger-ghost" title="停止这个后台任务" disabled={busy} onClick={() => void act(() => api(`/api/jobs/${job.id}/stop`, { method: "POST" }))}><CircleStop size={15} />停止</button>}
    </div>)}</div>}
  </section>;
}

// S49 and S50: the Panel surface those gates name. Machines, live Agent/Job tree and Worker slots for S49;
// incidents and their acknowledgement for S50. Everything here reads and writes through the same audited
// control-plane API as the rest of the Panel - no view keeps local state that would look like success.
function MachinesView({ machines, incidents, overview, onSelect, onChanged, onNotice }: {
  machines: MachineView | null; incidents: IncidentView | null; overview: Overview | null;
  onSelect: (id: string) => void; onChanged: () => Promise<void>; onNotice: (value: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (key: string, action: () => Promise<unknown>, message: string) => {
    setBusy(key);
    try { await action(); await onChanged(); onNotice(message); }
    catch (error) { onNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };
  const openIncidents = (incidents?.incidents ?? []).filter((item) => item.status === "OPEN");
  return <section className="page">
    <PageTitle eyebrow="S49 / S50" title="机器与事故" action={<button className="button ghost" onClick={() => void onChanged()}><RefreshCw size={15} />刷新</button>} />
    {machines && <div className="metrics">
      <Metric icon={<FolderGit2 size={16} />} label="控制面主机" value={machines.local.hostname}
        detail={`${machines.local.boundHost}:${machines.local.port} · ${machines.local.platform}`} />
      <Metric icon={<Activity size={16} />} label="占用的工位"
        value={`${machines.slots.filter((slot) => slot.busy).length}/${machines.slots.length}`}
        detail="正在执行子任务的 Worker 槽位" />
      <Metric icon={<Bot size={16} />} label="已注册远程机器" value={String(machines.daemons.length)}
        detail={machines.daemonEnrolmentEnabled ? "多机执行已接入" : "多机执行未启用，本部署仅本机"} />
    </div>}
    <section className="panel"><h3><Server size={15} /> Worker 槽位</h3>
      {(machines?.slots ?? []).length === 0 ? <p className="muted">尚未取得机器信息。</p> :
        <div className="rows">{machines!.slots.map((slot) => <div className="row" key={slot.slot}>
          <div><strong>{slot.slot}</strong>{slot.ticketId && <small> · 任务 {slot.ticketId}</small>}<br /><small>{slot.agentNodeId ? `Agent ${slot.agentNodeId.slice(0, 8)}` : "空闲"}</small></div>
          <StateBadge state={slot.busy ? "RUNNING" : "READY"} />
          {slot.ticketId && <button className="button ghost" onClick={() => onSelect(slot.ticketId!)}>打开任务</button>}
        </div>)}</div>}
    </section>
    <section className="panel"><h3><ClipboardList size={15} /> 任务与子任务树</h3>
      <TaskTable tasks={overview?.tasks ?? []} onSelect={onSelect} empty="暂无任务" />
    </section>
    <section className="panel"><h3><TriangleAlert size={15} /> 看门狗事故</h3>
      {!incidents || incidents.incidents.length === 0 ? <p className="muted">暂无事故记录。</p> :
        <div className="rows">{incidents.incidents.map((item) => <div className="row" key={item.id}>
          <div><strong>{item.kind}</strong> <small>{severityLabels[item.severity] ?? item.severity}</small><br /><small>{item.summary}</small><br /><small>任务 {item.ticketId}</small></div>
          <StateBadge state={item.status} />
          {item.status === "OPEN" && <button className="button" disabled={busy === item.id}
            onClick={() => void act(item.id, () => api(`/api/incidents/${item.id}/acknowledge`, { method: "POST", body: {} }), "事故已确认，动作已写入任务审计")}>
            {busy === item.id ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}确认</button>}
          <button className="button ghost" onClick={() => onSelect(item.ticketId)}>打开任务</button>
        </div>)}</div>}
      {openIncidents.length > 0 && <p className="muted">{openIncidents.length} 条事故待处理</p>}
    </section>
  </section>;
}

function ApprovalsView({ overview, onSelect, onChanged, onNotice }: { overview: Overview | null; onSelect: (id: string) => void; onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const awaiting = overview?.tasks.filter((task) => ["AWAITING_CONFIRMATION", "NEEDS_CLARIFICATION"].includes(task.state)) ?? [];
  const [busy, setBusy] = useState<string | null>(null);
  const decide = async (id: string, decision: "APPROVED" | "DENIED", remember = false) => {
    setBusy(id);
    try { await api(`/api/pending-actions/${id}`, { method: "POST", body: { decision, remember } }); await onChanged(); }
    catch (error) { onNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };
  return <><PageTitle eyebrow="系统不会自作主张：以下事项需要你亲自点头" title="待我批准" /><section className="section-block"><div className="section-heading"><h2>等你确认的任务</h2><span>{awaiting.length} 项</span></div><p className="section-note">点开任务查看 AI 的执行计划，确认之后才会开始执行。</p>{awaiting.length ? awaiting.map((task) => <button className="approval-task" key={task.id} onClick={() => onSelect(task.id)}><span><strong>{task.id}</strong><StateBadge state={task.state} /></span><p>{task.requestText}</p></button>) : <div className="empty compact"><CheckCircle2 size={22} /><p>没有待确认的任务</p></div>}</section><section className="section-block"><div className="section-heading"><h2>等你批准的操作</h2><span>{overview?.pendingActions.length ?? 0} 项</span></div><p className="section-note">自动批准只对本工单当前 Assignment、lease 和 Mandate 中的运行时确认生效；敏感路径、工作区逃逸、租约失效及其他硬阻断仍会拒绝。停止、重启或新 Assignment 后失效，仅 Administrator 可用。</p>{overview?.pendingActions.length ? overview.pendingActions.map((action) => <div className="action-item" key={action.id}><div className="action-title"><ShieldCheck size={18} /><span><strong>{action.toolName}</strong><small>任务 {action.ticketId} · 第 {action.leaseGeneration} 次授权</small></span></div><p>{action.reason}</p><pre>{action.summary}</pre><code title="操作内容指纹，批准与执行严格对应">内容指纹 SHA-256 {action.inputDigest}</code><div className="action-buttons"><button className="button" disabled={busy === action.id} onClick={() => void decide(action.id, "DENIED")}><X size={16} />拒绝</button><button className="button" disabled={busy === action.id} onClick={() => void decide(action.id, "APPROVED")}><Check size={16} />只批准这一次</button><button className="button primary" disabled={busy === action.id} onClick={() => void decide(action.id, "APPROVED", true)}><Check size={16} />本次任务内自动批准</button></div></div>) : <div className="empty compact"><ShieldCheck size={22} /><p>没有待处理的操作</p></div>}</section><ReleaseApprovalsSection onChanged={onChanged} onNotice={onNotice} /></>;
}

/**
 * The source-auto release: a standing permission that lets a source act without asking each time.
 *
 * Nothing here authorises itself. The list comes from proposals an acceptance run staged in the evidence
 * directory, and granting re-uses the same server-side checks as a hand-built request: every gate must have an
 * evidence file, the file must still hash to the digest shown, and the approver recorded is the person holding
 * this Panel session. An agent cannot reach this as a human, because the server refuses non-human principals.
 */
function ReleaseApprovalsSection({ onChanged, onNotice }: { onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const [proposals, setProposals] = useState<ReleaseProposal[]>([]);
  const [approvals, setApprovals] = useState<ReleaseApproval[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const [next, granted] = await Promise.all([
        api<ReleaseProposals>("/api/release-approvals/proposals"),
        api<{ approvals: ReleaseApproval[] }>("/api/release-approvals?includeRevoked=1"),
      ]);
      setProposals(next.proposals);
      setApprovals(granted.approvals);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    }
  }, [onNotice]);
  useEffect(() => { void load(); }, [load]);
  const grant = async (id: string) => {
    setBusy(true);
    try {
      await api(`/api/release-approvals/proposals/${encodeURIComponent(id)}/grant`, { method: "POST", body: {} });
      onNotice("放行已记录，批准人是你本人的面板会话。");
      await Promise.all([load(), onChanged()]);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
      await load();
    } finally { setBusy(false); }
  };
  const revoke = async (id: string) => {
    setBusy(true);
    try {
      await api(`/api/release-approvals/${encodeURIComponent(id)}/revoke`, { method: "POST", body: { reason: "操作者在面板中撤销" } });
      await Promise.all([load(), onChanged()]);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  };
  const pending = proposals.filter((item) => !item.alreadyGranted);
  return <section className="section-block">
    <div className="section-heading"><h2>等你点头的长期放行</h2><span>{pending.length} 项待批 · {approvals.filter((item) => !item.revokedAt).length} 项生效中</span></div>
    <p className="section-note">把外部来源切到「自动建单」之前，需要你批准一份覆盖指定门禁的发布放行。这份批准是持续有效的，撤销也在这里。系统不会替你点确认。</p>
    {pending.length === 0 && approvals.length === 0 && <div className="empty compact"><ShieldCheck size={22} /><p>没有待批的放行，也没有生效中的放行</p></div>}
    {pending.map((item) => <div className="action-item" key={item.id}>
      <div className="action-title"><LockKeyhole size={18} /><span><strong>{item.payload.scope ?? item.id}</strong><small>{(item.payload.requiredGateIds ?? []).join(" · ")}</small></span></div>
      {item.note && <p>{item.note}</p>}
      {item.problem && <p className="warn-text">这份提案不可用：{item.problem}</p>}
      {(item.payload.evidence ?? []).map((entry) => <div className="hash-list" key={entry.gateId}><dl><div><dt>{entry.gateId}</dt><dd className="mono">{entry.evidencePath}</dd><dd className="mono muted">SHA-256 {entry.sha256.slice(0, 16)}…</dd></div></dl></div>)}
      <div className="action-buttons"><button className="button primary" disabled={busy || item.problem !== null || !(item.payload.evidence?.length)} onClick={() => void grant(item.id)}><Check size={16} />批准这项长期放行</button></div>
    </div>)}
    {approvals.map((item) => <div className="action-item" key={item.id}>
      <div className="action-title"><FileCheck2 size={18} /><span><strong>{item.scope}</strong><small>{item.requiredGateIds.join(" · ")} · 批准人 {item.approver}</small></span></div>
      <p>{item.revokedAt ? `已于 ${item.revokedAt} 由 ${item.revokedBy} 撤销：${item.revokeReason ?? ""}` : `生效中，批准于 ${item.approvedAt}${item.expiresAt ? `，${item.expiresAt} 到期` : "，无到期时间"}`}</p>
      <code title="放行内容指纹">放行指纹 SHA-256 {item.approvalDigest}</code>
      {!item.revokedAt && <div className="action-buttons"><button className="button" disabled={busy} onClick={() => void revoke(item.id)}><X size={16} />撤销放行</button></div>}
    </div>)}
  </section>;
}

function SourceModeBadge({ state }: { state: string }) {
  const tone = state === "auto" ? "success" : state === "observe" ? "working" : "neutral";
  return <span className={`state ${tone}`}><span />{state === "auto" ? "自动建单" : state === "observe" ? "只观察" : "已关闭"}</span>;
}

function SourcesView({ sources, onChanged, onNotice }: { sources: SourceView | null; onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const setMode = async (sourceKind: string, sourceInstanceId: string, mode: "observe" | "auto") => {
    try {
      await api("/api/sources/mode", { method: "POST", body: { sourceKind, sourceInstanceId, mode } });
      await onChanged();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
      await onChanged();
    }
  };
  const settings = sources?.settings ?? [];
  return <>
    <PageTitle eyebrow="GitHub 与飞书事件进入 ControlPlane 的受控入口" title="外部来源" />
    <section className="metric-row">
      <Metric label="已登记来源" value={String(settings.length)} detail="每个来源独立游标与审批门禁" icon={<ExternalLink size={18} />} />
      <Metric label="观察记录" value={String(sources?.observations.length ?? 0)} detail="只模拟判断，不自动产生任务" icon={<ClipboardList size={18} />} />
      <Metric label="自动动作" value={String(sources?.actions.length ?? 0)} detail="每个外部事件最多持久化一次" icon={<Bot size={18} />} />
      <Metric label="有效发布批准" value={String((sources?.releaseApprovals ?? []).filter((item) => !item.revokedAt).length)} detail="撤销后 auto 立即被拒绝" icon={<ShieldCheck size={18} />} />
    </section>
    {settings.length ? <section className="section-block"><div className="section-heading"><h2>来源状态</h2><span>点击按钮切换；auto 还要求外部源开关与批准齐全</span></div>
      <div className="table-wrap"><table><thead><tr><th>来源</th><th>实例</th><th>当前模式</th><th>发布门禁</th><th>缺失证据</th><th>操作</th></tr></thead><tbody>
        {settings.map((setting) => {
          const key = `${setting.sourceKind}:${setting.sourceInstanceId}`;
          const gate = sources?.autoGates[key];
          return <tr key={key}>
            <td>{setting.sourceKind === "github" ? "GitHub" : setting.sourceKind}</td>
            <td className="mono">{setting.sourceInstanceId}</td>
            <td><SourceModeBadge state={setting.mode} /></td>
            <td>{gate?.allowed ? "满足" : "未满足"}</td>
            <td>{gate?.missingGateIds.join(" ") || "无"}</td>
            <td><div className="action-buttons"><button className="button" disabled={setting.mode === "observe"} onClick={() => void setMode(setting.sourceKind, setting.sourceInstanceId, "observe")}>观察</button><button className="button primary" disabled={setting.mode === "auto"} onClick={() => void setMode(setting.sourceKind, setting.sourceInstanceId, "auto")}>自动</button></div></td>
          </tr>;
        })}
      </tbody></table></div>
    </section> : <section className="section-block"><div className="empty compact"><ExternalLink size={22} /><p>尚未登记外部来源</p></div></section>}
    {sources?.events.length ? <section className="section-block"><div className="section-heading"><h2>最近事件</h2><span>{sources.events.length} 条</span></div>{sources.events.slice(0, 20).map((event) => <div className="queue-row" key={event.id}><span><strong>{event.eventType}</strong><small>{event.sourceInstanceId} · {event.externalThreadKey}</small></span><p>{event.title}</p></div>)}</section> : null}
    {sources?.actions.length ? <section className="section-block"><div className="section-heading"><h2>自动动作记录</h2><span>{sources.actions.length} 条</span></div>{sources.actions.slice(0, 40).map((action) => <div className="queue-row" key={action.id}><span><strong>{action.action}</strong><small>{action.sourceInstanceId} · {action.sourceEventId}</small></span><p>{action.rationale}</p></div>)}</section> : null}
  </>;
}

function SettingsView({ settings, fullAccess, onFullAccessChanged, onChanged, onNotice }: { settings: SettingsData; fullAccess: FullAccessView | null; onFullAccessChanged: () => Promise<void>; onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flagBusy, setFlagBusy] = useState<string | null>(null);
  // Keep budget usage live while this page is displayed; a failed refresh must not interrupt settings.
  useEffect(() => {
  const refresh = () => { void onChanged().catch(() => {}); };
  refresh();
  const timer = window.setInterval(refresh, 5000);
  return () => window.clearInterval(timer);
  }, [onChanged]);
  const [form, setForm] = useState({ id: "", name: "", sourcePath: "", policyVersion: "v1", allowedRoots: "src", commandId: "test", label: "运行测试", executable: "", args: "--test", timeoutMs: "300000", verifyOnDelivery: true, pushBranch: "", publishExecutable: "", publishArgs: "", publishTimeoutMs: "300000" });
  const update = (key: keyof typeof form, value: string | boolean) => setForm({ ...form, [key]: value });
  const register = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true);
    try {
      await api("/api/settings/projects", { method: "POST", body: { id: form.id, name: form.name, sourcePath: form.sourcePath, policyVersion: form.policyVersion, allowedRoots: form.allowedRoots.split(",").map((item) => item.trim()).filter(Boolean), commands: [{ id: form.commandId, label: form.label, executable: form.executable, args: form.args.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((item) => item.replace(/^"|"$/g, "")) ?? [], timeoutMs: Number(form.timeoutMs), verifyOnDelivery: form.verifyOnDelivery }], ...(form.pushBranch.trim() ? { pushBranch: form.pushBranch.trim() } : {}), ...(form.publishExecutable.trim() ? { publishCommand: { executable: form.publishExecutable.trim(), args: form.publishArgs.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((item) => item.replace(/^"|"$/g, "")) ?? [], timeoutMs: Number(form.publishTimeoutMs) } } : {}), activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 } });
      setOpen(false); await onChanged();
    } catch (error) { onNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const toggleFeature = async (name: string, enabled: boolean) => {
    setFlagBusy(name);
    try {
      await setFeatureFlag(name, enabled);
      await onChanged();
      onNotice(`${featureInfo[name]?.label ?? name} 已${enabled ? "开启" : "关闭"}。`);
    } catch (error) { onNotice(error instanceof Error ? error.message : String(error)); }
    finally { setFlagBusy(null); }
  };
  return <><PageTitle eyebrow="管理项目和安全边界" title="设置" action={<button className="button primary" title="把一个本地代码文件夹交给系统管理" onClick={() => setOpen(true)}><FolderGit2 size={16} />注册项目</button>} /><section className="section-block"><div className="section-heading"><h2>已注册项目</h2><span>{settings.projects.length} 个</span></div>{settings.projects.map((project) => <div className="project-item" key={project.id}><div className="project-title"><FolderGit2 size={19} /><span><strong>{project.name}</strong><small>代号 {project.id} · 规则版本 {project.policyVersion}</small></span></div><code title={project.sourcePath}>{project.sourcePath}</code>{(project.pushBranch || project.publishCommand) && <p className="muted">完全访问交付：{project.pushBranch ? `推送 origin/${project.pushBranch}` : "不推送"}{project.publishCommand ? ` · 发布程序 ${project.publishCommand.executable}` : " · 不发布"}</p>}<div className="settings-columns"><div><h3>允许改动的文件夹</h3>{project.allowedRoots.map((root) => <span className="tag" key={root}>{root}</span>)}</div><div><h3>交付前检查</h3>{project.commands.map((command) => <div className="command-line" key={command.id}><strong>{command.label}</strong><small>{command.verifyOnDelivery === false ? "仅作为后台任务运行" : "任务交付时自动运行"}</small><code>{command.executable} {command.args.join(" ")}</code></div>)}</div></div></div>)}{!settings.projects.length && <div className="empty"><FolderGit2 size={25} /><p>还没有注册项目，点右上角「注册项目」添加</p></div>}</section><FullAccessSection settings={settings} fullAccess={fullAccess} onChanged={onFullAccessChanged} onNotice={onNotice} /><section className="section-block"><h2>安全边界（固定，不可修改）</h2><p className="section-note">这些限制写死在系统里，保护你的电脑和数据，面板上改不了。</p><dl className="settings-grid"><div><dt>协议版本</dt><dd>{settings.protocolVersion}</dd></div><div><dt>AI 模型</dt><dd>{settings.model.provider} / {settings.model.name}</dd></div><div><dt>AI 分工</dt><dd>{settings.model.roles.map((role) => roleLabels[role] ?? role).join(" · ")}</dd></div><div><dt>单个任务上限</dt><dd>{settings.budget.activeMinutes} 分钟 · 最多修复 {settings.budget.repairRounds} 轮 · 20 万 token</dd></div><div><dt>全系统每日上限</dt><dd>{settings.systemBudget.settings.dailyLimit.toLocaleString()} token</dd></div><div><dt>全系统每周上限</dt><dd>{settings.systemBudget.settings.weeklyLimit.toLocaleString()} token</dd></div><div><dt>访问范围</dt><dd>仅本机（{settings.access.bind}）</dd></div><div><dt>对外写入</dt><dd>默认禁止 · 仅完全访问授权的新工单例外</dd></div><div><dt>生产环境访问</dt><dd>默认禁止 · 仅完全访问授权的新工单例外</dd></div></dl></section><AssistantBudgetSection settings={settings} /><section className="section-block"><div className="section-heading"><h2>功能开关</h2><span>{settings.features.assistant ? "哆啦A屁 · 已开启" : "哆啦A屁 · 未开启"}</span></div><p className="section-note">绿色 = 已开启，灰色 = 未开启。鼠标停在标签上可以看到每个功能的说明。哆啦A屁、助理编排、长期记忆可以直接点击切换；关闭助理后首页只显示一行提示，其它功能不受影响。</p><FeatureTags features={settings.features} onToggle={(name, enabled) => void toggleFeature(name, enabled)} busyName={flagBusy} /></section>{open && <div className="modal-backdrop"><form className="modal project-form" onSubmit={(event) => void register(event)}><div className="section-heading"><h2>注册本地仓库</h2><button type="button" className="icon-button" aria-label="关闭" onClick={() => setOpen(false)}><X size={17} /></button></div><p className="section-note">把一个本地代码文件夹交给系统管理，并规定助手能改哪里、交付前跑什么检查。</p><div className="form-grid"><label>项目代号<input required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="小写字母、数字、短横线，如 my-app" value={form.id} onChange={(event) => update("id", event.target.value)} /></label><label>项目名称<input required placeholder="给人看的名字，如 我的应用" value={form.name} onChange={(event) => update("name", event.target.value)} /></label></div><label>代码文件夹完整路径<input required placeholder="例如 D:\projects\my-app" value={form.sourcePath} onChange={(event) => update("sourcePath", event.target.value)} /></label><label>允许改动的子文件夹<input required placeholder="用逗号分隔，例如 src,test" value={form.allowedRoots} onChange={(event) => update("allowedRoots", event.target.value)} /></label><p className="hint">助手只能改上面列出的文件夹，其他位置一律碰不了。</p><div className="form-grid"><label>检查命令代号<input required placeholder="如 test" value={form.commandId} onChange={(event) => update("commandId", event.target.value)} /></label><label>检查名称<input required placeholder="给人看的名字，如 运行测试" value={form.label} onChange={(event) => update("label", event.target.value)} /></label></div><label>检查程序路径<input required placeholder="例如 C:\Program Files\nodejs\node.exe" value={form.executable} onChange={(event) => update("executable", event.target.value)} /></label><label>检查参数<input placeholder="例如 --test" value={form.args} onChange={(event) => update("args", event.target.value)} /></label><label>最长运行时间（毫秒）<input type="number" min={1000} max={300000} step={1000} value={form.timeoutMs} onChange={(event) => update("timeoutMs", event.target.value)} /></label><p className="hint">1000 毫秒 = 1 秒。超过这个时间检查会被强制停止。</p><label className="check-row"><input type="checkbox" checked={form.verifyOnDelivery} onChange={(event) => update("verifyOnDelivery", event.target.checked)} /><span>交付时运行验证</span></label><label>推送分支（完全访问交付）<input placeholder="例如 feature/auto-delivery；留空则不推送" value={form.pushBranch} onChange={(event) => update("pushBranch", event.target.value)} /></label><div className="form-grid"><label>发布程序（可选）<input placeholder="发布程序的完整路径" value={form.publishExecutable} onChange={(event) => update("publishExecutable", event.target.value)} /></label><label>发布参数<input placeholder="例如 publish --yes" value={form.publishArgs} onChange={(event) => update("publishArgs", event.target.value)} /></label></div><label>发布超时（毫秒）<input type="number" min={1000} max={600000} step={1000} value={form.publishTimeoutMs} onChange={(event) => update("publishTimeoutMs", event.target.value)} /></label><p className="hint">推送和发布只在完全访问工单的交付检查与复核都通过后执行。凭证写在受保护的项目配置文件里，不要填在面板里。</p><div className="modal-actions"><button type="button" className="button" onClick={() => setOpen(false)}>取消</button><button className="button primary" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}注册</button></div></form></div>}</>;
}

/**
 * The always-visible full-access warning strip. It renders only while at least one project grant is enabled,
 * and closing from here still demands the Administrator password because the server re-verifies every write.
 */
function FullAccessBanner({ grants, onChanged, onNotice }: { grants: FullAccessGrant[]; onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const [target, setTarget] = useState<FullAccessGrant | null>(null);
  const enabled = grants.filter((grant) => grant.enabled);
  if (!enabled.length) return null;
  return <>
    {enabled.map((grant) => <div className="full-access-banner" role="status" key={grant.projectId}>
      <ShieldCheck size={18} />
      <div><strong>项目 {grant.projectId}：完全访问已开启</strong><span>第 {grant.epoch} 次开启 · 本周期已自动开工 {grant.autoStartCount} / 3 · 开启人 {grant.enabledBy ?? "—"} · {grant.enabledAt ?? "—"}</span></div>
      <button className="button danger-ghost" onClick={() => setTarget(grant)}>立即关闭</button>
    </div>)}
    {target && <SecretPrompt
      title="关闭完全访问"
      description={`项目 ${target.projectId} 将回到默认的严格模式：新工单不再自动开工，执行器也不再获得对外写入与生产访问能力。已在执行的任务不会被停止。`}
      confirmLabel="重新验证并关闭" danger
      onConfirm={async (secret) => {
        await setFullAccess(target.projectId, { enabled: false, secret });
        onNotice(`项目 ${target.projectId} 的完全访问已关闭。`);
        await onChanged();
      }}
      onClose={() => setTarget(null)}
    />}
  </>;
}

/**
 * Settings → 完全访问. Off by default, per project, and every toggle needs the Administrator password again.
 * The grant survives a restart; enabling bumps an epoch and resets the 3-auto-start counter.
 */
function FullAccessSection({ settings, fullAccess, onChanged, onNotice }: { settings: SettingsData; fullAccess: FullAccessView | null; onChanged: () => Promise<void>; onNotice: (value: string) => void }) {
  const [target, setTarget] = useState<{ projectId: string; enabled: boolean } | null>(null);
  const grants = new Map((fullAccess?.grants ?? []).map((grant) => [grant.projectId, grant]));
  const audit = fullAccess?.audit ?? [];
  const auditLabels: Record<string, string> = { ENABLED: "开启", DISABLED: "关闭", AUTO_START: "自动开工", AUTO_START_REFUSED: "自动开工被拒绝" };
  return <section className="section-block">
    <div className="section-heading"><h2>完全访问（高风险）</h2><span>{settings.features.assistant ? "按项目独立控制" : "需先开启哆啦A屁"}</span></div>
    <p className="section-note">默认关闭。开启后只对此后新建的助理工单生效：同一开启周期最多自动开工 3 张，有歧义的工单永不自动开工，机器身份不能代替你批准开工。执行器会获得对外写入与生产访问能力，但破坏性 Git、链接创建、审计与授权记录篡改始终拒绝。开启、关闭都要重新输入管理员密码；关闭只阻止新开工，不停止在途任务。</p>
    {settings.projects.map((project) => {
      const grant = grants.get(project.id);
      return <div className="project-item" key={project.id}>
        <div className="project-title"><ShieldCheck size={19} /><span><strong>{project.name}</strong><small>代号 {project.id} · {grant?.enabled ? `已开启 · 第 ${grant.epoch} 次 · 自动开工 ${grant.autoStartCount}/3` : "默认关闭"}</small></span></div>
        {grant?.enabled && <p className="muted">开启人 {grant.enabledBy ?? "—"} · {grant.enabledAt ?? "—"}{grant.disabledAt ? ` · 上次关闭 ${grant.disabledAt}` : ""}</p>}
        <div className="action-buttons"><button className={`button ${grant?.enabled ? "danger-ghost" : "primary"}`} disabled={!settings.features.assistant} onClick={() => setTarget({ projectId: project.id, enabled: !grant?.enabled })}>{grant?.enabled ? "立即关闭" : "开启完全访问"}</button></div>
      </div>;
    })}
    {!settings.projects.length && <p className="section-note">还没有注册项目。</p>}
    <h3>最近记录</h3>
    {audit.length === 0 ? <p className="section-note">还没有完全访问记录。</p>
      : <div className="hash-list">{audit.slice(0, 20).map((entry) => <div key={entry.seq}><dt>{auditLabels[entry.action] ?? entry.action} · {entry.projectId}</dt><dd className="mono">{entry.createdAt} · {entry.actor} · 第 {entry.epoch} 次{entry.ticketId ? ` · 工单 ${entry.ticketId}` : ""} · {entry.detail}</dd></div>)}</div>}
    {target && <SecretPrompt
      title={target.enabled ? "开启完全访问" : "关闭完全访问"}
      description={target.enabled
        ? `将为项目 ${target.projectId} 开启完全访问：此后新建的助理工单可以自动开工（每个开启周期最多 3 张），执行器可获得对外写入与生产访问能力。请重新输入管理员密码确认。`
        : `项目 ${target.projectId} 将回到默认的严格模式。在途任务不会被停止。`}
      confirmLabel={target.enabled ? "重新验证并开启" : "重新验证并关闭"} danger={!target.enabled}
      onConfirm={async (secret) => {
        await setFullAccess(target.projectId, { enabled: target.enabled, secret });
        onNotice(target.enabled ? `项目 ${target.projectId} 的完全访问已开启。` : `项目 ${target.projectId} 的完全访问已关闭。`);
        await onChanged();
      }}
      onClose={() => setTarget(null)}
    />}
  </section>;
}

/** Re-authentication for permission changes. The password value never leaves this submit call. */
function SecretPrompt({ title, description, confirmLabel, danger, onConfirm, onClose }: {
  title: string; description: string; confirmLabel: string; danger?: boolean;
  onConfirm: (secret: string) => Promise<void>; onClose: () => void;
}) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!secret) return;
    setBusy(true); setError(null);
    try { await onConfirm(secret); onClose(); }
    catch (issue) { setError(issue instanceof Error ? issue.message : String(issue)); }
    finally { setBusy(false); }
  };
  return <div className="modal-backdrop"><form className="modal" role="dialog" aria-modal="true" aria-labelledby="secret-title" onSubmit={(event) => void submit(event)}>
    <div className="modal-icon"><LockKeyhole size={22} /></div>
    <h2 id="secret-title">{title}</h2>
    <p>{description}</p>
    <label>管理员密码<input type="password" autoComplete="current-password" value={secret} onChange={(event) => setSecret(event.target.value)} /></label>
    {error && <p className="warn-text">{error}</p>}
    <div className="modal-actions"><button type="button" className="button" onClick={onClose}>取消</button><button className={`button ${danger ? "danger" : "primary"}`} disabled={busy || !secret}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}{confirmLabel}</button></div>
  </form></div>;
}

/**
 * Why this Ticket is where it is: the source event that opened it, every mandate and revocation, the parent
 * chain, and the settled usage. Fetched only when a person expands it, and read-only by construction - the
 * server route it calls writes nothing.
 */
function WhyTraceSection({ ticketId, onNotice }: { ticketId: string; onNotice: (value: string) => void }) {
  const [trace, setTrace] = useState<WhyTrace | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (!next || trace || loading) return;
    setLoading(true);
    try {
      const value = await api<{ why: WhyTrace }>(`/api/tasks/${encodeURIComponent(ticketId)}/why`);
      setTrace(value.why);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    } finally { setLoading(false); }
  };
  const tokens = (trace?.usage ?? []).reduce((sum, record) => sum + (record.total ?? 0), 0);
  const byRole = new Map<string, { calls: number; tokens: number }>();
  for (const record of trace?.usage ?? []) {
    const entry = byRole.get(record.role) ?? { calls: 0, tokens: 0 };
    entry.calls += 1; entry.tokens += record.total ?? 0;
    byRole.set(record.role, entry);
  }
  return <section className="detail-section">
    <div className="section-heading"><h2><button className="button" onClick={() => void toggle()}>{loading ? "正在取溯源…" : "溯源（为什么走到这一步）"}</button></h2>
      {trace && <span>{trace.chain.length} 层父工单 · {trace.mandates.length} 次批准 · {tokens} tokens</span>}</div>
    {open && trace && <>
      <p className="section-note">这一屏全部是只读汇总：来源事件、批准与撤销历史、父工单链、事件与计费。点它不会改动任何东西。</p>
      <h3>父工单链</h3>
      {trace.chain.length === 0 ? <p className="section-note">这本身就是根工单，没有上游 Follow-up。</p>
        : <ol className="hash-list">{trace.chain.map((link) => <li key={`${link.ticketId}-${link.parentTicketId}`}><div><dt>子</dt><dd className="mono">{link.ticketId}</dd><dt>父</dt><dd className="mono">{link.parentTicketId}</dd></div></li>)}</ol>}
      {trace.chainTruncated && <p className="warn-text">父链在截断处停止展开（环或超过上限），上面的列表不完整。</p>}
      <h3>批准与撤销</h3>
      {trace.mandates.length === 0 ? <p className="section-note">还没有 Mandate，说明这张工单尚未被任何人确认过。</p>
        : <div className="hash-list">{trace.mandates.map((item) => <div key={item.id}><dt>{item.id.slice(0, 8)}</dt><dd className="mono">{item.createdAt} · 约定 {item.contractHash.slice(0, 12)}… · 批准 {item.approvalHash.slice(0, 12)}…{item.revokedAt ? ` · 已撤销 ${item.revokedAt}` : " · 生效中"}</dd></div>)}</div>}
      <h3>来源事件</h3>
      {trace.sourceEvent
        ? <p className="mono">{trace.sourceEvent.sourceKind} · {trace.sourceEvent.sourceInstanceId} · {trace.sourceEvent.receivedAt}</p>
        : <p className="section-note">无绑定来源事件：{trace.sourceEventError ?? "未知原因"}</p>}
      <h3>用量合计</h3>
      {trace.usage.length === 0 ? <p className="section-note">这次工单没有产生计费记录。</p>
        : <div className="hash-list">{[...byRole.entries()].map(([role, value]) => <div key={role}><dt>{role}</dt><dd>{value.calls} 次调用 · {value.tokens} tokens</dd></div>)}</div>}
    </>}
  </section>;
}
