import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync,
} from "node:fs";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkerPendingAction } from "@superagent/contracts";
import { forceTerminateProcessTree, rpcInvocation, scriptPath } from "./job-host.js";

interface Pending { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

export interface RpcOptions {
  role: "Worker" | "Reviewer";
  workspacePath: string;
  mandatePath: string;
  runtimePath: string;
  approvalHash: string;
  assignmentId: string;
  agentNodeId?: string | null | undefined;
  agentMode?: "worker" | "read_only" | undefined;
  agentRole?: "standard" | "coordinator" | undefined;
  allowedRoots?: string[] | undefined;
  leaseGeneration: number;
  brokerToken: string;
  brokerPort: number;
  soulPath: string;
  gateExtensionPath: string;
  piCliPath: string;
  piAgentDir?: string;
  nodeExecutable: string;
  powerShellExecutable: string;
  workerHome: string;
  resumeSessionPath?: string | null | undefined;
  resumeCursor?: string | null | undefined;
  environment: NodeJS.ProcessEnv;
  onPendingAction: (action: WorkerPendingAction & { rpcId: string }) => void;
  onTurnStart?: (() => void) | undefined;
  onSettled: (text: string) => void;
  onFailure: (error: string) => void;
}

const piAgentConfigFiles = ["models.json", "settings.json"] as const;

export function preparePiAgentDirectory(workerHome: string, scopeId: string, brokerToken: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(scopeId)) throw new Error("Pi Agent scope identifier is invalid.");
  if (!brokerToken) throw new Error("Pi Agent broker token is missing.");
  const sourceDirectory = path.join(workerHome, "agent");
  const agentDirectory = path.join(workerHome, "agent-runtime", scopeId);
  mkdirSync(agentDirectory, { recursive: true });
  for (const file of piAgentConfigFiles) {
    const source = path.join(sourceDirectory, file);
    if (!existsSync(source)) throw new Error(`Pi Agent configuration is missing: ${file}.`);
    copyFileSync(source, path.join(agentDirectory, file));
  }
  writeFileSync(
    path.join(agentDirectory, "auth.json"),
    `${JSON.stringify({ upstream: { type: "api_key", key: brokerToken } })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return agentDirectory;
}

export function clearPiAgentCredentials(agentDirectory: string): void {
  try {
    rmSync(path.join(agentDirectory, "auth.json"), { force: true });
  } catch {
    // Session teardown remains authoritative if credential cleanup fails.
  }
}

export function piToolsForRole(
  role: "Worker" | "Reviewer",
  agentMode: "worker" | "read_only" = "worker",
  agentRole: "standard" | "coordinator" = "standard",
): string {
  // Pi filters extension-registered tools through the same --tools allowlist as
  // built-ins, so the boundary-gate control tools must be named here or the
  // model never sees them (delegate_agent/background jobs stay unavailable).
  const agentControlTools = "delegate_agent,agent_status,cancel_agent";
  const teamCoordinatorTools = "submit_team_plan,team_status,request_revision,request_finalization,cancel_agent";
  const backgroundJobTools = "start_background_job,background_job_status,stop_background_job";
  if (role === "Reviewer") return "read,grep,find,ls";
  if (agentRole === "coordinator") {
    if (agentMode !== "read_only") throw new Error("Coordinator tools require a read-only Agent.");
    return `read,grep,find,ls,${teamCoordinatorTools}`;
  }
  if (agentMode === "read_only") return `read,grep,find,ls,${agentControlTools}`;
  // Pi's shell tool name is OS-specific; the boundary gate evaluates both bash and powershell.
  const shellTool = process.platform === "win32" ? "powershell" : "bash";
  return `read,${shellTool},edit,write,grep,find,ls,${agentControlTools},${backgroundJobTools}`;
}

export function buildPiArguments(options: RpcOptions): string[] {
  const args = [
    options.piCliPath, "--mode", "rpc", "--no-extensions", "--extension", options.gateExtensionPath,
    "--append-system-prompt", options.soulPath, "--tools", piToolsForRole(options.role, options.agentMode, options.agentRole), "--no-mcp", "--no-approve",
    "--provider", "upstream", "--model", "deepseek-v4.1-flash",
    ...(options.resumeSessionPath
      ? ["--session", options.resumeSessionPath]
      : ["--session-dir", path.join(options.workerHome, "sessions", options.agentNodeId ?? options.assignmentId)]),
    "--name", `superagent-${options.role.toLowerCase()}-${options.agentNodeId ?? options.assignmentId}`,
  ];
  return args;
}

export function buildPiEnvironment(options: RpcOptions): NodeJS.ProcessEnv {
  const allowed = [
    "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "USERPROFILE", "HOME",
    "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PSModuleAnalysisCachePath",
  ] as const;
  const scoped: NodeJS.ProcessEnv = {};
  for (const name of allowed) {
    const value = options.environment[name];
    if (value !== undefined) scoped[name] = value;
  }
  return {
    ...scoped,
    USERPROFILE: options.workerHome,
    HOME: options.workerHome,
    PI_CODING_AGENT_DIR: options.piAgentDir ?? `${options.workerHome}\\agent`,
    PI_CODING_AGENT_SESSION_DIR: path.join(options.workerHome, "sessions"),
    PI_SUPERAGENT_BROKER_TOKEN: options.brokerToken,
    PI_SUPERAGENT_BROKER_PORT: String(options.brokerPort),
    PI_SUPERAGENT_MANDATE_PATH: options.mandatePath,
    PI_SUPERAGENT_APPROVAL_HASH: options.approvalHash,
    PI_SUPERAGENT_ASSIGNMENT_ID: options.assignmentId,
    ...(options.agentNodeId ? { PI_SUPERAGENT_AGENT_NODE_ID: options.agentNodeId } : {}),
    PI_SUPERAGENT_AGENT_MODE: options.agentMode ?? "worker",
    PI_SUPERAGENT_AGENT_ROLE: options.agentRole ?? "standard",
    ...(options.allowedRoots ? { PI_SUPERAGENT_ALLOWED_ROOTS: JSON.stringify(options.allowedRoots) } : {}),
    PI_SUPERAGENT_LEASE_GENERATION: String(options.leaseGeneration),
    PI_SUPERAGENT_COMMAND_RUNTIME: options.runtimePath,
    PI_SUPERAGENT_AUDIT_DIR: path.join(options.workerHome, "devai-gate", options.agentNodeId ?? options.assignmentId),
  };
}

function sanitizeDiagnostic(value: unknown): string {
  if (value === null || value === undefined) return "";
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return (serialized ?? String(value))
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(["']?(?:api[_-]?key|token|authorization)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 600);
}

export function promptFailureMessage(response: any): string {
  const disposition = typeof response?.data?.disposition === "string" ? response.data.disposition : null;
  const detail = sanitizeDiagnostic(response?.error ?? response?.data?.error ?? response?.data?.message);
  const reason = response?.success === false
    ? `Pi RPC rejected the prompt (success=false${disposition ? `, disposition=${disposition}` : ""}).`
    : `Pi handled the prompt without starting it${disposition ? ` (disposition=${disposition})` : ""}.`;
  return detail ? `${reason} ${detail}` : reason;
}

export class PiRpcClient {
  private child: ChildProcess | null = null;
  private readonly pending = new Map<string, Pending>();
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private stderr = "";
  private readonly extensionErrors: string[] = [];
  private nextId = 1;
  private assistantText = "";
  private turnFailed = false;
  private turnFailureReported = false;
  private stopping = false;
  sessionPath: string | null = null;
  sessionCursor: string | null = null;

  constructor(private readonly options: RpcOptions) {}

  async start(): Promise<void> {
    if (this.child) throw new Error("RPC is already running.");
    const args = buildPiArguments(this.options);
    const hostScript = scriptPath(import.meta.url, "rpc-job-host");
    const host = rpcInvocation({
      windowsExecutable: this.options.powerShellExecutable,
      nodeExecutable: this.options.nodeExecutable,
      script: hostScript,
      cli: this.options.piCliPath,
      workspace: this.options.workspacePath,
      argumentJson: JSON.stringify(args),
    });
    this.child = spawn(host.executable, host.args, {
      cwd: this.options.workspacePath,
      env: buildPiEnvironment(this.options),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: host.detached,
    });
    this.child.stdout!.on("data", (chunk) => this.drain(this.decoder.write(Buffer.from(chunk))));
    this.child.stdout!.on("end", () => this.drain(this.decoder.end()));
    this.child.stderr!.on("data", (chunk) => { this.stderr = `${this.stderr}${Buffer.from(chunk).toString("utf8")}`.slice(-8000); });
    this.child.on("exit", (code, signal) => {
      const error = new Error(`Pi RPC host exited code=${code} signal=${signal}: ${this.getDiagnostics()}`);
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
      this.pending.clear();
      if (!this.stopping) this.options.onFailure(error.message);
    });
    this.child.on("error", (error) => {
      // Spawn failures (e.g. ENOENT) may never emit "exit"; reject pending
      // requests immediately instead of waiting for the RPC timeout.
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
      this.pending.clear();
      this.options.onFailure(error.message);
    });
    // Pi cold start (spawn + extension load + model registry) can be slow on
    // machines with endpoint security; keep the inner budget under the broker's
    // 180s start budget while leaving ample room for initialization.
    const state = await this.send({ type: "get_state" }, 120000);
    if (!state.success || state.data?.model?.id !== "deepseek-v4.1-flash") throw new Error("Pinned model could not be initialized in RPC mode.");
    this.sessionPath = state.data?.sessionFile ?? null;
    if (this.options.resumeCursor) {
      const entries = await this.send({ type: "get_entries", since: this.options.resumeCursor }, 10000);
      if (!entries.success) throw new Error("Persisted Pi session cursor cannot be resumed.");
    }
  }

  getDiagnostics(): string {
    return [sanitizeDiagnostic(this.stderr), ...this.extensionErrors]
      .filter(Boolean)
      .join(" | ")
      .slice(0, 2000);
  }

  async prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<void> {
    const response = await this.send({
      type: "prompt",
      message,
      ...(streamingBehavior ? { streamingBehavior } : {}),
    }, 60000);
    if (!response.success || response.data?.disposition === "handled") throw new Error(promptFailureMessage(response));
  }

  answer(actionId: string, approved: boolean): void {
    this.write({ type: "extension_ui_response", id: actionId, ...(approved ? { confirmed: true } : { cancelled: true }) });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) { this.child = null; return; }
    this.stopping = true;
    try { await this.send({ type: "clear_queue" }, 5000); } catch { /* Job termination remains authoritative. */ }
    try { await this.send({ type: "abort" }, 8000); } catch { /* EOF triggers TerminateJobObject in the host. */ }
    child.stdin?.end();
    await forceTerminateProcessTree(child);
    this.child = null;
  }

  private write(value: unknown): void {
    if (!this.child?.stdin?.writable) throw new Error("RPC stdin is unavailable.");
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  private send(command: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const id = `superagent-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`RPC timeout: ${command.type}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ ...command, id }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  private drain(input: string): void {
    this.buffer += input;
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let record: any;
      try { record = JSON.parse(line); }
      catch { this.options.onFailure("Pi emitted malformed RPC JSON."); continue; }
      if (record.type === "response" && record.id) {
        const pending = this.pending.get(record.id);
        if (pending) { this.pending.delete(record.id); clearTimeout(pending.timer); pending.resolve(record); }
      } else if (record.type === "extension_ui_request" && record.method === "confirm") {
        try {
          const action = JSON.parse(record.message ?? "{}") as WorkerPendingAction;
          if (record.title !== "pi-superagent-action" || !action.inputDigest) throw new Error("Invalid action marker.");
          this.options.onPendingAction({ ...action, id: String(record.id), rpcId: String(record.id) });
        } catch { this.answer(String(record.id), false); }
      } else if (record.type === "extension_error") {
        const source = sanitizeDiagnostic(record.extensionPath ?? record.extension ?? "unknown extension");
        const detail = sanitizeDiagnostic(record.error ?? record.message ?? record.data ?? "unspecified extension error");
        this.extensionErrors.push(`${source}: ${detail}`);
        if (this.extensionErrors.length > 8) this.extensionErrors.shift();
      } else if (record.type === "turn_start" || record.type === "agent_start") {
        this.turnFailed = false;
        this.turnFailureReported = false;
        this.options.onTurnStart?.();
      } else if (record.type === "message_end" && record.message?.role === "assistant") {
        if (record.message.stopReason === "error") {
          this.turnFailed = true;
          if (!this.turnFailureReported) {
            this.turnFailureReported = true;
            this.options.onFailure(sanitizeDiagnostic(record.message.errorMessage) || "Pi model turn failed.");
          }
        } else {
          this.assistantText = (record.message.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("");
        }
      } else if (record.type === "agent_settled") {
        if (!this.stopping && !this.turnFailed) {
          void this.updateSession().finally(() => this.options.onSettled(this.assistantText));
        }
      }
    }
  }

  private async updateSession(): Promise<void> {
    try {
      const [state, entries] = await Promise.all([this.send({ type: "get_state" }, 10000), this.send({ type: "get_entries" }, 10000)]);
      if (state.success) this.sessionPath = state.data?.sessionFile ?? this.sessionPath;
      if (entries.success) this.sessionCursor = entries.data?.leafId ?? this.sessionCursor;
    } catch { /* Cursor failure is surfaced by the control plane as an incomplete status. */ }
  }
}
