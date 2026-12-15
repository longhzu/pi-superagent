import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { canonicalJson, verifyMandate, type CommandTemplate, type Mandate } from "@superagent/contracts";

export type GateAction = "allow" | "confirm" | "block";
export interface GateDecision {
  action: GateAction;
  reason: string;
  inputDigest: string;
}

export interface CommandRuntime {
  commandId: string;
  executablePath: string;
  executableSha256: string;
  cwd: string;
  environmentDigest: string;
  scriptDigest: string;
  scriptPaths: string[];
}

export interface GateContext {
  root: string;
  mandate: Mandate;
  allowedRoots: string[];
  approvalHash: string;
  assignmentId: string;
  leaseGeneration: number;
  commandRuntime: CommandRuntime[];
}

/** Full access is a property of a verified Mandate, never of tool or model input. */
export function hasFullAccess(context: GateContext | null): boolean {
  return context?.mandate.contract.remoteWrite === true && context.mandate.contract.productionAccess === true;
}

export function loadGateContext(input: {
  root: string;
  mandatePath: string;
  approvalHash: string;
  assignmentId: string;
  leaseGeneration: number;
  commandRuntimePath: string;
  allowedRootsJson?: string;
}): GateContext {
  const mandate = JSON.parse(readFileSync(input.mandatePath, "utf8")) as Mandate;
  if (!verifyMandate(mandate) || mandate.approvalHash !== input.approvalHash) {
    throw new Error("Mandate or approval hash is invalid.");
  }
  const runtime = JSON.parse(readFileSync(input.commandRuntimePath, "utf8")) as CommandRuntime[];
  if (!Array.isArray(runtime)) throw new Error("Command runtime manifest is invalid.");
  const allowedRoots = input.allowedRootsJson
    ? JSON.parse(input.allowedRootsJson) as unknown
    : mandate.contract.allowedRoots;
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0 ||
      !allowedRoots.every((root) => typeof root === "string" && root.length > 0 && mandate.contract.allowedRoots.includes(root))) {
    throw new Error("Agent allowed roots are invalid or expand the Mandate.");
  }
  return {
    root: path.resolve(input.root),
    mandate,
    allowedRoots: [...new Set(allowedRoots)],
    approvalHash: input.approvalHash,
    assignmentId: input.assignmentId,
    leaseGeneration: input.leaseGeneration,
    commandRuntime: runtime,
  };
}

export function isSensitivePath(value: string): boolean {
  const normalized = value.replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  return segments.some((segment) =>
    [".git", ".ssh", ".aws", ".gnupg", ".netrc", ".npmrc", ".pypirc"].includes(segment) ||
    segment === ".env" || (segment.startsWith(".env.") && !/\.(example|sample|template)$/.test(segment)) ||
    /credential|id_(?:rsa|dsa|ecdsa|ed25519)/.test(segment) || /\.(pem|key|p12|pfx|crt|cer|der)$/.test(segment)
  );
}

function nearestExisting(candidate: string): string {
  let current = path.resolve(candidate);
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

function inside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveTarget(root: string, rawPath: string): { absolute: string; real: string } {
  const absolute = path.resolve(root, rawPath);
  const nearest = nearestExisting(absolute);
  const info = lstatSync(nearest);
  if (info.isSymbolicLink() || (process.platform === "win32" && (info as unknown as { isJunction?: () => boolean }).isJunction?.())) {
    // realpath below is authoritative; no target is trusted from its lexical path.
  }
  return { absolute, real: realpathSync.native(nearest) };
}

function isProtectedStatePath(value: string): boolean {
  // The component may sit at the start of a path or be a bare relative token in a
  // command line, so whitespace, quotes, separators and redirections are boundaries too.
  return /(?:^|[\s"'=(:,>|&;\\/])(?:devai-gate|superagent-state)(?:[\\/]|$)/i.test(value);
}

function allowedWrite(context: GateContext, rawPath: string): string | null {
  const fullAccess = hasFullAccess(context);
  if (!fullAccess && isSensitivePath(rawPath)) return "Sensitive paths are denied.";
  const { absolute, real } = resolveTarget(context.root, rawPath);
  if (isProtectedStatePath(absolute) || isProtectedStatePath(real)) return "Control-plane and audit state is always protected.";
  if (fullAccess) return null;
  const rootReal = realpathSync.native(context.root);
  if (!inside(absolute, context.root) || !inside(real, rootReal)) return "Path or reparse target escapes the workspace.";
  const rel = path.relative(context.root, absolute).replaceAll("\\", "/");
  if (!context.allowedRoots.some((root) => rel === root || rel.startsWith(`${root}/`))) {
    return "Write path is outside the approved roots.";
  }
  return null;
}

export function tokenizeCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote = "";
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = "";
      else current += char;
    } else if (char === '"' || char === "'") quote = char;
    else if (/\s/.test(char)) {
      if (current) tokens.push(current);
      current = "";
    } else current += char;
  }
  if (quote) return null;
  if (current) tokens.push(current);
  return tokens;
}

function hardCommandBlock(command: string, fullAccess: boolean): string | null {
  // Destructive history operations and link creation never become available.
  if (/\bgit\s+(?:reset|clean|merge|update-ref)\b/i.test(command)) return "Destructive Git history operations are always hard denied.";
  if (/\bNew-Item\b[^\r\n;|]*?-ItemType\s+(?:Junction|SymbolicLink|HardLink)\b/i.test(command) || /\bmklink\b/i.test(command) || /\bfsutil\s+hardlink\b/i.test(command)) {
    return "Link and reparse-point creation is hard denied.";
  }
  if (isProtectedStatePath(command)) return "Control-plane and audit state is always protected.";
  if (fullAccess) return null;
  if (/\bgit\s+(?:push|add|commit)\b/i.test(command)) return "Git mutation and remote write are hard denied.";
  if (/\bgh\s+pr\s+create\b/i.test(command)) return "Pull request creation is hard denied.";
  if (/\b(?:npm\s+publish|vercel\s+deploy|netlify\s+deploy|wrangler\s+deploy|firebase\s+deploy|docker\s+push)\b/i.test(command)) return "Publish and deploy are hard denied.";
  if (/(?:^|[\s;|&])(?:ssh|scp|rsync)(?:\s|$)/i.test(command)) return "Remote shell and copy are hard denied.";
  if (/\b(?:git\s+(?:clone|fetch|pull|submodule)|curl|wget|invoke-webrequest|invoke-restmethod|start-bitstransfer|test-netconnection|nc|ncat|telnet|ftp)\b/i.test(command)) {
    return "Network access is hard denied.";
  }
  if (/\b(?:node|nodejs)(?:\.exe)?\s+(?:-e|-p|-pe|--eval|--print)(?:\s|$)/i.test(command) || /\b(?:python|python3|py)(?:\.exe)?\s+-c(?:\s|$)/i.test(command)) {
    return "Dynamic interpreter evaluation is hard denied.";
  }
  if (/\b(?:powershell|pwsh)(?:\.exe)?\s+-command(?:\s|$)/i.test(command) || /\bcmd(?:\.exe)?\s+\/c(?:\s|$)/i.test(command) || /\b(?:bash|sh)\s+-c(?:\s|$)/i.test(command)) {
    return "Nested shell evaluation is hard denied.";
  }
  if (/\bNew-Item\b[^\r\n;|]*?-ItemType\s+(?:Junction|SymbolicLink|HardLink)\b/i.test(command) || /\bmklink\b/i.test(command) || /\bfsutil\s+hardlink\b/i.test(command)) {
    return "Link and reparse-point creation is hard denied.";
  }
  return null;
}

function readOnlyCommand(argv: string[]): boolean {
  const executable = path.basename(argv[0] ?? "").replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  const args = argv.slice(1);
  if (["ls", "dir", "cat", "type", "get-childitem", "get-content", "findstr"].includes(executable)) return true;
  if (executable === "git") return ["status", "diff", "log", "show", "rev-parse"].includes(args[0] ?? "");
  if (["node", "npm", "npx"].includes(executable)) return ["--version", "-v"].includes(args[0] ?? "");
  return false;
}

function readCommandTargetsWorkspaceOnly(context: GateContext, argv: string[]): boolean {
  const executable = path.basename(argv[0] ?? "").replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  if (!["ls", "dir", "cat", "type", "get-childitem", "get-content", "findstr"].includes(executable)) return true;
  const rootReal = realpathSync.native(context.root);
  for (const token of argv.slice(1)) {
    if (token.startsWith("-")) continue;
    if (executable === "findstr" && /^\/[a-z]+$/i.test(token)) continue;
    if (!token || /^[-+]?\d+(?:\.\d+)?$/.test(token)) continue;
    if (isSensitivePath(token)) return false;
    try {
      const target = resolveTarget(context.root, token);
      if (!inside(target.absolute, context.root) || !inside(target.real, rootReal) || isSensitivePath(target.real)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function commandDigest(command: CommandTemplate): string {
  return createHash("sha256").update(canonicalJson(command)).digest("hex");
}

export function commandEnvironmentDigest(command: CommandTemplate, env: NodeJS.ProcessEnv = process.env): string {
  const names = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", ...Object.keys(command.env ?? {})]);
  const values: Record<string, string> = {};
  for (const name of [...names].sort()) values[name] = command.env?.[name] ?? env[name] ?? "";
  return createHash("sha256").update(canonicalJson(values)).digest("hex");
}

function fileDigest(filePath: string): string | null {
  try { return createHash("sha256").update(readFileSync(filePath)).digest("hex"); }
  catch { return null; }
}

function scriptsDigest(paths: string[]): string | null {
  const hash = createHash("sha256");
  try {
    for (const filePath of [...paths].sort()) {
      hash.update(filePath).update("\0").update(readFileSync(filePath)).update("\0");
    }
    return hash.digest("hex");
  } catch { return null; }
}

export function approvedCommandMismatch(context: GateContext, argv: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  let mismatch = "COMMAND_NOT_APPROVED";
  for (const command of context.mandate.contract.commands) {
    const expected = [command.executable, ...command.args];
    if (argv.length !== expected.length || !argv.every((value, index) => value === expected[index])) {
      mismatch = "ARGV";
      continue;
    }
    const runtime = context.commandRuntime.find((entry) => entry.commandId === command.id);
    if (!runtime || runtime.commandId !== command.id) {
      mismatch = "RUNTIME_MISSING";
      continue;
    }
    if (path.isAbsolute(command.executable) && path.resolve(argv[0] ?? "") !== path.resolve(runtime.executablePath)) {
      mismatch = "EXECUTABLE_PATH";
      continue;
    }
    if (!inside(path.resolve(runtime.cwd), path.resolve(context.root)) || path.resolve(runtime.cwd) !== path.resolve(context.root)) {
      mismatch = "CWD";
      continue;
    }
    if (fileDigest(runtime.executablePath) !== runtime.executableSha256) {
      mismatch = "EXECUTABLE_DIGEST";
      continue;
    }
    if (scriptsDigest(runtime.scriptPaths) !== runtime.scriptDigest) {
      mismatch = "SCRIPT_DIGEST";
      continue;
    }
    if (commandEnvironmentDigest(command, env) !== runtime.environmentDigest) {
      mismatch = "ENVIRONMENT_DIGEST";
      continue;
    }
    return commandDigest(command).length === 64 ? null : "COMMAND_DIGEST";
  }
  return mismatch;
}

export function resolveApprovedCommand(context: GateContext, commandId: string, env: NodeJS.ProcessEnv = process.env): { command: CommandTemplate; runtime: CommandRuntime } {
  const command = context.mandate.contract.commands.find((candidate) => candidate.id === commandId);
  const runtime = context.commandRuntime.find((candidate) => candidate.commandId === commandId);
  if (!command || !runtime) throw new Error("Verification command is not in the Mandate runtime manifest.");
  const argv = [command.executable, ...command.args];
  const mismatch = approvedCommandMismatch(context, argv, env);
  if (mismatch) {
    const detail = mismatch === "ENVIRONMENT_DIGEST"
      ? `: expected=${runtime.environmentDigest} actual=${commandEnvironmentDigest(command, env)}`
      : "";
    throw new Error(`Verification command runtime or exact argv drifted from the approved binding (${mismatch}${detail}).`);
  }
  return { command, runtime };
}

function writeIntent(command: string): boolean {
  return /(?:^|[^<])>>?|\b(?:Out-File|Set-Content|Add-Content|Tee-Object|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item)\b|\b(?:cp|copy|mv|move|rm|del|erase|tee|touch|mkdir|md)\b|\bgit\s+apply\b/i.test(command);
}

function commandTargetsWorkspaceOnly(context: GateContext, command: string): boolean {
  const targets: string[] = [];
  for (const match of command.matchAll(/(?:\d?>>?|\*>>?)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
    const target = match[1] ?? match[2] ?? match[3];
    if (target) targets.push(target);
  }
  for (const match of command.matchAll(/\b(?:Set-Content|Add-Content|Out-File|Tee-Object|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item)\b([^;|\r\n]*)/gi)) {
    const tokens = tokenizeCommand(match[1] ?? "") ?? [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index] ?? "";
      if (/^-(?:literalpath|path|filepath|destination|target)$/i.test(token) && tokens[index + 1]) targets.push(tokens[index + 1]!);
      if (/^-(?:literalpath|path|filepath|destination|target):/i.test(token)) targets.push(token.slice(token.indexOf(":") + 1));
    }
    const positional = tokens.filter((token) => !token.startsWith("-") && !/^[-+]?[\d.]+$/.test(token));
    if (/^\s*(?:Set-Content|Add-Content|Out-File|Tee-Object)/i.test(match[0]) && positional[0]) targets.push(positional[0]);
    if (/^\s*(?:Copy-Item|Move-Item|Remove-Item)/i.test(match[0])) targets.push(...positional);
  }
  for (const target of targets) {
    if (/^\$null$/i.test(target)) continue;
    if (allowedWrite(context, target)) return false;
  }
  return true;
}

export function evaluateToolCall(context: GateContext | null, toolName: string, input: unknown): GateDecision {
  try {
    return evaluateToolCallUnchecked(context, toolName, input);
  } catch {
    return {
      action: "block",
      reason: "Tool gate evaluation failed; action blocked.",
      inputDigest: createHash("sha256").update(canonicalJson({ toolName, input })).digest("hex"),
    };
  }
}

function evaluateToolCallUnchecked(context: GateContext | null, toolName: string, input: unknown): GateDecision {
  const record = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const rawPath = typeof record.path === "string" ? record.path : typeof record.file_path === "string" ? record.file_path : null;
  const command = typeof record.command === "string" ? record.command : null;
  const inputDigest = createHash("sha256").update(canonicalJson({ toolName, input })).digest("hex");
  const lower = toolName.toLowerCase();
  const isShell = ["bash", "powershell", "shell", "exec", "terminal"].includes(lower);
  const isWrite = ["write", "edit", "apply_patch", "patch", "delete", "move"].includes(lower);
  const isRead = ["read", "grep", "find", "ls"].includes(lower);
  const isControlTool = [
    "delegate_agent", "agent_status", "cancel_agent",
    "submit_team_plan", "team_status", "request_revision", "request_finalization",
    "start_background_job", "background_job_status", "stop_background_job",
  ].includes(lower);
  const deny = (reason: string): GateDecision => ({ action: "block", reason, inputDigest });
  const fullAccess = hasFullAccess(context);
  if (!fullAccess && rawPath && isSensitivePath(rawPath)) return deny("Sensitive file access is denied.");
  if (!fullAccess && command && /(?:\.env|\.ssh|credential|id_rsa|id_ed25519|\.pem\b|\.key\b)/i.test(command)) return deny("Sensitive file access through shell is denied.");
  if (!context) {
    const safeRead = isRead && rawPath !== null && !path.isAbsolute(rawPath) && !rawPath.split(/[\\/]/).includes("..");
    return safeRead ? { action: "allow", reason: "Read-only relative workspace access without a mandate.", inputDigest } : deny("No valid Mandate; only non-sensitive relative read tools are available.");
  }
  if (rawPath) {
    if (fullAccess) {
      const target = resolveTarget(context.root, rawPath);
      if (isProtectedStatePath(target.absolute) || isProtectedStatePath(target.real)) return deny("Control-plane and audit state is always protected.");
    } else {
      const target = resolveTarget(context.root, rawPath);
      const rootReal = realpathSync.native(context.root);
      if (!inside(target.absolute, context.root) || !inside(target.real, rootReal) || isSensitivePath(target.real)) {
        return deny("Read/write target escapes the workspace or resolves to a sensitive path.");
      }
    }
  }
  if (isControlTool) return { action: "allow", reason: "Lease-bound ControlPlane agent tool.", inputDigest };
  if (isWrite) {
    if (!rawPath) return deny("Write tool has no path.");
    const problem = allowedWrite(context, rawPath);
    return problem ? deny(problem) : { action: "allow", reason: "Write is inside approved roots.", inputDigest };
  }
  if (isRead) return { action: "allow", reason: "Read-only tool allowed.", inputDigest };
  if (!isShell) return deny("Unknown tool is outside the pinned tool set.");
  if (!command) return deny("Shell command is missing.");
  const hardBlock = hardCommandBlock(command, fullAccess);
  if (hardBlock) return deny(hardBlock);
  const argv = tokenizeCommand(command);
  if (!argv || argv.length === 0) return deny("Command argv cannot be parsed.");
  if (!fullAccess && commandTargetsWorkspaceOnly(context, command) === false) return deny("Shell redirection escapes approved roots.");
  if (readOnlyCommand(argv)) {
    if (!fullAccess && !readCommandTargetsWorkspaceOnly(context, argv)) return deny("Read target escapes the workspace or resolves to a sensitive path.");
    return { action: "allow", reason: fullAccess ? "Full-access read-only command allowed." : "Explicit read-only command allowed.", inputDigest };
  }
  if (fullAccess) return { action: "allow", reason: "Full-access shell command allowed.", inputDigest };
  if (/(?:&&|\|\||(?<!\|)\|(?!\|)|;|\r?\n|\$\(|`|(?<!&)&(?!&))/.test(command) || /[$%]/.test(command)) {
    return { action: "confirm", reason: "Compound or dynamic commands require one-time Administrator approval.", inputDigest };
  }
  if (approvedCommandMismatch(context, argv) === null) return { action: "allow", reason: "Exact argv and runtime binding match.", inputDigest };
  return { action: "confirm", reason: writeIntent(command) ? "Unapproved shell write requires one-time approval." : "Unregistered command requires one-time approval.", inputDigest };
}
