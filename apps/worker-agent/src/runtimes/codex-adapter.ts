import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExecutorUsageSnapshot } from "@superagent/contracts";
import type { RuntimeCallbacks, WorkerRuntime } from "./runtime-adapter.js";

export interface CodexRuntimeOptions {
  cliPath: string;
  sourceHomePath: string;
  runHomePath: string;
  workspacePath: string;
  model: string;
  reasoning: string;
  sandbox: "read-only" | "workspace-write";
  nodeExecutable: string;
  powerShellExecutable: string;
  environment: NodeJS.ProcessEnv;
  callbacks: RuntimeCallbacks;
}

interface CommandInvocation {
  executable: string;
  args: string[];
  shell: boolean;
}

const copiedCodexConfigFiles = ["auth.json", "config.toml"] as const;
const blockedCodexSections = new Set(["marketplaces", "plugins", "mcp_servers", "projects", "desktop"]);

function sectionRoot(line: string): string | null {
  const match = line.match(/^\[\s*([^\[\]]+?)\s*\]\s*$/);
  if (!match) return null;
  return (match[1] ?? "").split(/[.\s]/, 1)[0]?.replace(/^["']|["']$/g, "").toLowerCase() ?? null;
}

export function prepareCodexRunHome(sourceHomePath: string, runHomePath: string): void {
  if (!existsSync(sourceHomePath)) throw new Error("Codex profile home is missing.");
  const sourceConfig = path.join(sourceHomePath, "config.toml");
  if (!existsSync(sourceConfig)) throw new Error("Codex config.toml is missing from the profile home.");
  rmSync(runHomePath, { recursive: true, force: true });
  mkdirSync(runHomePath, { recursive: true });

  let skippingSection = false;
  let skippingNotify = false;
  const sanitized: string[] = [];
  for (const line of readFileSync(sourceConfig, "utf8").split(/\r?\n/)) {
    const root = sectionRoot(line);
    if (root !== null) {
      skippingSection = blockedCodexSections.has(root);
      skippingNotify = false;
      if (!skippingSection) sanitized.push(line);
      continue;
    }
    if (skippingSection) continue;
    if (skippingNotify) {
      if (/^\s*\]\s*,?\s*$/.test(line)) skippingNotify = false;
      continue;
    }
    if (/^\s*notify\s*=\s*\[/.test(line)) {
      const closing = line.lastIndexOf("]");
      skippingNotify = closing < line.indexOf("[");
      continue;
    }
    const catalog = line.match(/^\s*model_catalog_json\s*=\s*(['"])(.+)\1\s*$/);
    if (catalog) {
      const configured = catalog[2] ?? "";
      const sourceCatalog = path.isAbsolute(configured)
        ? path.resolve(configured)
        : path.resolve(sourceHomePath, configured);
      if (!existsSync(sourceCatalog)) throw new Error("Codex model catalog is missing from the profile home.");
      const targetName = path.basename(sourceCatalog);
      copyFileSync(sourceCatalog, path.join(runHomePath, targetName));
      sanitized.push(`model_catalog_json = ${JSON.stringify(targetName)}`);
      continue;
    }
    sanitized.push(line);
  }
  writeFileSync(path.join(runHomePath, "config.toml"), `${sanitized.join("\n").trim()}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  const sourceAuth = path.join(sourceHomePath, "auth.json");
  if (existsSync(sourceAuth)) {
    const targetAuth = path.join(runHomePath, "auth.json");
    copyFileSync(sourceAuth, targetAuth);
    chmodSync(targetAuth, 0o600);
  }
}

function normalizeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] as const) {
    const value = env[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

export function buildCodexInvocation(options: CodexRuntimeOptions, commandArgs: string[]): CommandInvocation {
  const extension = path.extname(options.cliPath).toLowerCase();
  if (extension === ".ps1") {
    return {
      executable: options.powerShellExecutable,
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", options.cliPath, ...commandArgs],
      shell: false,
    };
  }
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    return { executable: options.nodeExecutable, args: [options.cliPath, ...commandArgs], shell: false };
  }
  if (extension === ".cmd" || extension === ".bat") {
    throw new Error("Codex .cmd/.bat shims are not accepted; configure a direct executable, JavaScript entry, or PowerShell wrapper.");
  }
  return {
    executable: options.cliPath,
    args: commandArgs,
    shell: false,
  };
}

export function buildCodexExecArguments(options: Pick<CodexRuntimeOptions, "workspacePath" | "model" | "reasoning" | "sandbox">): string[] {
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "--color", "never",
    "-C", options.workspacePath,
    "-s", options.sandbox,
    "-m", options.model,
    "-c", `model_reasoning_effort=${JSON.stringify(options.reasoning)}`,
    "-c", 'approval_policy="never"',
    "-",
  ];
}

function sanitizeDiagnostic(value: string): string {
  return value
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(["']?(?:api[_-]?key|token|authorization)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 2000);
}

export function parseCodexUsage(value: unknown): ExecutorUsageSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const fields = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"] as const;
  const numbers = Object.fromEntries(fields.map((field) => [field, raw[field]])) as Record<(typeof fields)[number], unknown>;
  if (fields.some((field) => typeof numbers[field] !== "number" || !Number.isInteger(numbers[field]) || (numbers[field] as number) < 0)) {
    return null;
  }
  const inputTokens = numbers.input_tokens as number;
  const cachedInputTokens = numbers.cached_input_tokens as number;
  const outputTokens = numbers.output_tokens as number;
  const reasoningOutputTokens = numbers.reasoning_output_tokens as number;
  if (cachedInputTokens > inputTokens || reasoningOutputTokens > outputTokens) return null;
  if (inputTokens + outputTokens <= 0) return null;
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens };
}

export class CodexRuntimeAdapter implements WorkerRuntime {
  private child: ChildProcess | null = null;
  private decoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stderr = "";
  private assistantText = "";
  private started = false;
  private stopping = false;
  private failed = false;
  private settled = false;
  private finalized = false;
  private failureReported = false;
  private turnCompleted = false;
  private executorUsage: ExecutorUsageSnapshot | null = null;
  private completionTimer: NodeJS.Timeout | null = null;

  sessionPath: string | null = null;
  sessionCursor: string | null = null;

  constructor(private readonly options: CodexRuntimeOptions) {}

  async start(): Promise<void> {
    if (this.started) throw new Error("Codex runtime is already prepared.");
    prepareCodexRunHome(this.options.sourceHomePath, this.options.runHomePath);
    const invocation = buildCodexInvocation(this.options, ["--version"]);
    const probe = spawnSync(invocation.executable, invocation.args, {
      cwd: this.options.workspacePath,
      env: { ...normalizeEnvironment(this.options.environment), CODEX_HOME: this.options.runHomePath },
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      shell: invocation.shell,
    });
    if (probe.status !== 0) {
      this.cleanupHome();
      throw new Error(`Codex executable probe failed: ${sanitizeDiagnostic(probe.stderr || probe.stdout || probe.error?.message || "unknown error")}`);
    }
    this.started = true;
  }

  async prompt(message: string): Promise<void> {
    if (!this.started) throw new Error("Codex runtime is not prepared.");
    if (this.child) throw new Error("Codex follow-up input is unsupported during an active exec run; input was not delivered.");
    if (this.settled) throw new Error("Codex ephemeral exec cannot be resumed; start a new attempt instead.");
    const args = buildCodexExecArguments(this.options);
    const invocation = buildCodexInvocation(this.options, args);
    if (invocation.args.length === 0) throw new Error("Codex invocation has no command arguments.");
    this.stderr = "";
    this.stdoutBuffer = "";
    this.assistantText = "";
    this.failed = false;
    this.settled = false;
    this.stopping = false;
    this.turnCompleted = false;
    this.executorUsage = null;
    this.child = spawn(invocation.executable, invocation.args, {
      cwd: this.options.workspacePath,
      env: { ...normalizeEnvironment(this.options.environment), CODEX_HOME: this.options.runHomePath },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: invocation.shell,
    });
    const child = this.child;
    if (!child) throw new Error("Codex process did not start.");
    child.stdout!.on("data", (chunk) => this.drain(this.decoder.write(Buffer.from(chunk))));
    child.stdout!.on("end", () => this.drain(this.decoder.end()));
    child.stderr!.on("data", (chunk) => {
      this.stderr = `${this.stderr}${Buffer.from(chunk).toString("utf8")}`.slice(-16000);
    });
    child.once("error", (error) => {
      this.failed = true;
      if (!this.stopping) this.reportFailure(`Codex process failed: ${sanitizeDiagnostic(error.message)}`);
      this.finishCleanup();
    });
    child.once("exit", (code, signal) => {
      // Codex can leave a sandbox child holding inherited stdio handles open.
      // The process exit is authoritative; the short grace period lets the
      // final JSONL record drain even when the "close" event never arrives.
      setTimeout(() => this.finishChild(code, signal), 500).unref();
    });
    child.once("close", (code, signal) => this.finishChild(code, signal));
    child.stdin!.end(message, "utf8");
  }

  answer(): void {
    throw new Error("Codex native approval prompts are disabled; no interactive answer is available.");
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.stopping = true;
    if (child) {
      this.terminateProcessTree(child);
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(resolve, 10_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    if (this.completionTimer) {
      clearTimeout(this.completionTimer);
      this.completionTimer = null;
    }
    this.child = null;
    this.finishCleanup();
  }

  getDiagnostics(): string {
    return sanitizeDiagnostic(this.stderr);
  }

  private drain(input: string): void {
    this.stdoutBuffer += input;
    while (true) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      let event: Record<string, any>;
      try {
        event = JSON.parse(line) as Record<string, any>;
      } catch {
        this.failed = true;
        this.options.callbacks.onFailure("Codex emitted malformed JSONL output.");
        continue;
      }
      this.acceptEvent(event);
    }
  }

  private acceptEvent(event: Record<string, any>): void {
    if (event.type === "thread.started") {
      this.sessionCursor = typeof event.thread_id === "string" ? event.thread_id : null;
      return;
    }
    if (event.type === "turn.started") {
      this.options.callbacks.onTurnStart?.();
      return;
    }
    if (event.type === "item.completed" && event.item) {
      const type = String(event.item.type ?? "");
      if (["agent_message", "assistant_message", "message"].includes(type) && typeof event.item.text === "string") {
        this.assistantText = event.item.text;
      }
      return;
    }
    if (event.type === "turn.failed" || event.type === "error") {
      this.failed = true;
      const detail = event.error?.message ?? event.message ?? event.error ?? "Codex turn failed.";
      this.reportFailure(sanitizeDiagnostic(String(detail)));
      return;
    }
    if (event.type === "turn.completed") {
      const usage = parseCodexUsage(event.usage);
      if (!usage) {
        this.failed = true;
        this.reportFailure("Codex turn.completed did not include valid token usage.");
        const child = this.child;
        if (child && child.exitCode === null) this.terminateProcessTree(child);
        return;
      }
      this.executorUsage = usage;
      try {
        this.options.callbacks.onExecutorUsage?.(usage);
      } catch (error) {
        this.failed = true;
        this.reportFailure(`Codex usage callback failed: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error))}`);
        const child = this.child;
        if (child && child.exitCode === null) this.terminateProcessTree(child);
        return;
      }
      this.turnCompleted = true;
      const child = this.child;
      if (child && child.exitCode === null) this.terminateProcessTree(child);
    }
  }

  private finishChild(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.completionTimer) {
      clearTimeout(this.completionTimer);
      this.completionTimer = null;
    }
    this.child = null;
    if (this.stopping) {
      this.finishCleanup();
      return;
    }
    if (this.turnCompleted && !this.failed) {
      this.settled = true;
      this.options.callbacks.onSettled(this.assistantText || "Codex completed without an assistant message.");
    } else if (this.failed || code !== 0) {
      const detail = sanitizeDiagnostic(this.stderr || this.assistantText || `exit code ${code}, signal ${signal}`);
      this.reportFailure(`Codex exec failed: ${detail}`);
    } else {
      this.settled = true;
      this.options.callbacks.onSettled(this.assistantText || "Codex completed without an assistant message.");
    }
    this.finishCleanup();
  }

  private reportFailure(message: string): void {
    if (this.failureReported) return;
    this.failureReported = true;
    this.options.callbacks.onFailure(message);
  }

  private terminateProcessTree(child: ChildProcess): void {
    if (!child.pid) return;
    if (process.platform === "win32") {
      spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), [
        "/PID", String(child.pid), "/T", "/F",
      ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    } else {
      child.kill("SIGTERM");
    }
  }

  private finishCleanup(): void {
    if (this.child) return;
    if (!this.cleanupHome()) {
      this.reportFailure("Codex runtime home cleanup failed; the attempt must be treated as failed.");
    }
  }

  private cleanupHome(): boolean {
    if (!existsSync(this.options.runHomePath)) return true;
    for (const file of copiedCodexConfigFiles) {
      try {
        rmSync(path.join(this.options.runHomePath, file), { force: true });
      } catch {
        // The recursive cleanup below verifies the directory is actually gone.
      }
    }
    let aclResetCount = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        rmSync(this.options.runHomePath, { recursive: true, force: true });
      } catch {
        if (
          process.platform === "win32" &&
          attempt === (aclResetCount === 0 ? 2 : 7)
        ) {
          aclResetCount += 1;
          const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
          spawnSync(path.join(systemRoot, "System32", "takeown.exe"), [
            "/F", this.options.runHomePath, "/R", "/D", "Y",
          ], { encoding: "utf8", timeout: 30_000, windowsHide: true });
          spawnSync(path.join(systemRoot, "System32", "icacls.exe"), [
            this.options.runHomePath, "/reset", "/T", "/C", "/Q",
          ], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        }
      }
      if (!existsSync(this.options.runHomePath)) return true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    return !existsSync(this.options.runHomePath);
  }
}
