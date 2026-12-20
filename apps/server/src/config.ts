import { existsSync, readFileSync } from "node:fs";
import path, { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { ProjectPolicy } from "@superagent/contracts";
import { BUDGET_POLICY, normalizeRoot } from "./domain/policy.js";
import {
  getExecutorProfile,
  loadProfileRegistry,
  type ExecutorProfileDefinition,
  type ProfileRegistry,
} from "./models/profile-registry.js";

const commandSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  label: z.string().min(1).max(120),
  executable: z.string().min(1).max(240),
  args: z.array(z.string().max(500)).max(40),
  timeoutMs: z.number().int().min(1000).max(300000),
  verifyOnDelivery: z.boolean().optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export const projectInputSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  name: z.string().min(1).max(120),
  sourcePath: z.string().min(1),
  policyVersion: z.string().min(1).max(80),
  allowedRoots: z.array(z.string().min(1)).min(1).max(100),
  commands: z.array(commandSchema).max(50),
  activeMinutes: z.number().int().min(1).max(BUDGET_POLICY.activeMinutesCap).default(BUDGET_POLICY.activeMinutesCap),
  repairRounds: z.number().int().min(1).max(BUDGET_POLICY.repairRoundsCap).default(BUDGET_POLICY.repairRoundsCap),
  // Still a literal, deliberately: a policy file must not negotiate the ceiling. It is now the same literal
  // the fence uses, instead of a second copy of the number.
  tokenLimit: z.literal(BUDGET_POLICY.tokenLimit).default(BUDGET_POLICY.tokenLimit),
  // The model this project's contracts bind. Optional, so existing policy files keep compiling to the
  // same bytes; when present it becomes part of the deterministic contract instead of being decided at
  // request time by the broker alone.
  model: z.object({
    provider: z.string().min(1).max(60),
    name: z.string().min(1).max(120),
  }).optional(),
  // Full-access deliveries only. Both are optional so every existing policy file keeps loading; when
  // neither is present a verified full-access delivery records an explicit "publish skipped" event.
  pushBranch: z.string().regex(/^[A-Za-z0-9._\/-]{1,200}$/).optional(),
  pushEnv: z.record(z.string(), z.string()).optional(),
  publishCommand: z.object({
    executable: z.string().min(1).max(240),
    args: z.array(z.string().max(500)).max(40).default([]),
    timeoutMs: z.number().int().min(1000).max(600000).default(300000),
    env: z.record(z.string(), z.string()).optional(),
  }).optional(),
});
const fileSchema = z.object({ schemaVersion: z.literal("0.1"), projects: z.array(projectInputSchema).max(100) });

/**
 * The optional semantic memory provider. Absent means the panel runs on the structured
 * Chain-of-Recall alone, exactly as before; nothing is sent anywhere and there is no fallback that
 * invents memory. The URL is an address, never a credential: a bearer token, when the operator needs
 * one, lives in the environment variable named here and is read only by the provider.
 */
export interface HindsightConfig {
  baseUrl: string;
  bankId: string;
  /** The shared bank used by the assistant and its executors. Always a different bank from bankId. */
  sharedBankId: string;
  timeoutMs: number;
  tokenEnvVar?: string;
}

export interface SuperAgentConfig {
  rootDir: string;
  projectsPath: string;
  controlDir: string;
  dataDir: string;
  workDir: string;
  evidenceDir: string;
  webDistDir: string;
  host: "127.0.0.1";
  port: number;
  brokerPort: number;
  upstreamTimeoutMs: number;
  workerSlots: 1 | 2 | 4;
  workerPipe: string;
  piCliPath: string;
  codexCliPath: string;
  codexHomePath: string;
  gateExtensionPath: string;
  soulPath: string;
  authFile: string;
  nodeExecutable: string;
  gitExecutable: string;
  powerShellExecutable: string;
  aclScriptPath: string;
  workerHome: string;
  workerSid: string | null;
  workerEnvironment: Record<string, string>;
  executorProfiles: ProfileRegistry;
  defaultRootProfile: ExecutorProfileDefinition;
  defaultDelegatedProfile: ExecutorProfileDefinition;
  reviewerProfile: ExecutorProfileDefinition;
  projects: ProjectPolicy[];
  /** Null when PI_SUPERAGENT_HINDSIGHT_URL is unset; the panel then uses the structured port only. */
  hindsight: HindsightConfig | null;
  /**
   * New assistant home page (P0). Off unless PI_SUPERAGENT_ASSISTANT_HOME_V2 is exactly "1".
   * Presentation only: ledger writes, event catch-up and backfill keep running when it is off.
   * The assistant master flag still has priority in the overview response.
   */
  assistantHomeV2: boolean;
}

function envPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer port.`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be between 1 and 65535.`);
  return value;
}

function defaultWorkerPipe(): string {
  if (process.platform === "win32") return "\\\\.\\pipe\\pi-superagent-worker";
  const runtimeDirectory = process.env.XDG_RUNTIME_DIR || "/tmp";
  return resolve(runtimeDirectory, "pi-superagent-worker.sock");
}

function envWorkerPipe(env: NodeJS.ProcessEnv): string {
  const value = env.PI_SUPERAGENT_WORKER_PIPE ?? defaultWorkerPipe();
  if (process.platform === "win32") {
    if (!/^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/.test(value)) {
      throw new Error("PI_SUPERAGENT_WORKER_PIPE must be a local Windows named pipe.");
    }
    return value;
  }
  if (!isAbsolute(value) || value.includes("\0") || Buffer.byteLength(value, "utf8") > 100 ||
      value.split("/").includes("..")) {
    throw new Error("PI_SUPERAGENT_WORKER_PIPE must be a bounded absolute local Unix socket path.");
  }
  return value;
}

function envWorkerSlots(env: NodeJS.ProcessEnv): 1 | 2 | 4 {
  const raw = env.PI_SUPERAGENT_WORKER_SLOTS ?? "1";
  if (!["1", "2", "4"].includes(raw)) throw new Error("PI_SUPERAGENT_WORKER_SLOTS must be 1, 2, or 4.");
  return Number(raw) as 1 | 2 | 4;
}

function envUpstreamTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS ?? "180000";
  if (!/^\d+$/.test(raw)) throw new Error("PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS must be an integer millisecond value.");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1000 || value > 600000) {
    throw new Error("PI_SUPERAGENT_UPSTREAM_TIMEOUT_MS must be between 1000 and 600000.");
  }
  return value;
}

function envAssistantHomeV2(env: NodeJS.ProcessEnv): boolean {
  const raw = env.PI_SUPERAGENT_ASSISTANT_HOME_V2;
  if (raw === undefined || raw === "") return false;
  if (raw !== "0" && raw !== "1") {
    throw new Error("PI_SUPERAGENT_ASSISTANT_HOME_V2 must be 0, 1, or unset.");
  }
  return raw === "1";
}

function envHindsight(env: NodeJS.ProcessEnv): HindsightConfig | null {
  const raw = env.PI_SUPERAGENT_HINDSIGHT_URL?.trim();
  if (!raw) return null;
  let parsed: URL;
  try { parsed = new URL(raw); }
  catch { throw new Error("PI_SUPERAGENT_HINDSIGHT_URL must be an absolute http(s) URL."); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("PI_SUPERAGENT_HINDSIGHT_URL must use http or https.");
  }
  // An embedded userinfo is a credential in a URL that would travel through logs, config dumps and
  // worker environments. Refuse it; the token env var is the only supported channel.
  if (parsed.username || parsed.password) {
    throw new Error("PI_SUPERAGENT_HINDSIGHT_URL must not embed credentials; use PI_SUPERAGENT_HINDSIGHT_TOKEN_ENV instead.");
  }
  const bankId = env.PI_SUPERAGENT_HINDSIGHT_BANK ?? "pi-superagent";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(bankId)) {
    throw new Error("PI_SUPERAGENT_HINDSIGHT_BANK must be 1-64 characters of letters, digits, dot, underscore or dash.");
  }
  const sharedBankId = env.PI_SUPERAGENT_HINDSIGHT_SHARED_BANK ?? "pi-superagent-shared";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sharedBankId)) {
    throw new Error("PI_SUPERAGENT_HINDSIGHT_SHARED_BANK must be 1-64 characters of letters, digits, dot, underscore or dash.");
  }
  if (sharedBankId === bankId) {
    throw new Error("PI_SUPERAGENT_HINDSIGHT_SHARED_BANK must differ from PI_SUPERAGENT_HINDSIGHT_BANK.");
  }
  const rawTimeout = env.PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS ?? "10000";
  if (!/^\d+$/.test(rawTimeout)) throw new Error("PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS must be an integer millisecond value.");
  const timeoutMs = Number(rawTimeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    throw new Error("PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS must be between 1000 and 120000.");
  }
  const tokenEnvVar = env.PI_SUPERAGENT_HINDSIGHT_TOKEN_ENV?.trim() || undefined;
  if (tokenEnvVar !== undefined && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tokenEnvVar)) {
    throw new Error("PI_SUPERAGENT_HINDSIGHT_TOKEN_ENV must name an environment variable.");
  }
  return {
    baseUrl: raw.replace(/\/+$/, ""),
    bankId,
    sharedBankId,
    timeoutMs,
    ...(tokenEnvVar === undefined ? {} : { tokenEnvVar }),
  };
}

export function loadConfig(input: { rootDir: string; env?: NodeJS.ProcessEnv }): SuperAgentConfig {
  const env = input.env ?? process.env;
  const rootDir = resolve(input.rootDir);
  const deploymentRoot = env.PI_SUPERAGENT_HOME ? resolve(env.PI_SUPERAGENT_HOME) : resolve(rootDir, "var");
  const controlDir = resolve(deploymentRoot, "control");
  const dataDir = resolve(deploymentRoot, "data");
  const projectsPath = resolve(rootDir, env.PI_SUPERAGENT_PROJECTS ?? "config/projects.yaml");
  if (!existsSync(projectsPath)) throw new Error(`Project policy file is missing: ${projectsPath}`);
  const parsed = fileSchema.parse(parseYaml(readFileSync(projectsPath, "utf8")));
  const agentProfilesPath = resolve(rootDir, env.PI_SUPERAGENT_AGENT_PROFILES ?? "config/agent-profiles.json");
  const executorProfiles = loadProfileRegistry(agentProfilesPath);
  const defaultRootProfile = getExecutorProfile(executorProfiles, env.PI_SUPERAGENT_ROOT_PROFILE ?? "pi-legacy-worker");
  const defaultDelegatedProfile = getExecutorProfile(executorProfiles, env.PI_SUPERAGENT_DELEGATE_PROFILE ?? "pi-legacy-worker");
  const reviewerProfile = getExecutorProfile(executorProfiles, env.PI_SUPERAGENT_REVIEWER_PROFILE ?? "pi-legacy-reviewer");
  if (defaultRootProfile.purpose !== "worker") throw new Error("Default root profile must have worker purpose.");
  if (defaultDelegatedProfile.purpose !== "worker") throw new Error("Default delegated profile must have worker purpose.");
  if (reviewerProfile.purpose !== "reviewer") throw new Error("Reviewer profile must have reviewer purpose.");
  const ids = new Set<string>();
  const projects = parsed.projects.map((project) => {
    if (ids.has(project.id)) throw new Error(`Duplicate project ID: ${project.id}`);
    ids.add(project.id);
    const sourcePath = isAbsolute(project.sourcePath) ? resolve(project.sourcePath) : resolve(rootDir, project.sourcePath);
    const { model, pushBranch, pushEnv, publishCommand, ...rest } = project;
    const normalizedPublish = publishCommand === undefined ? undefined : {
      executable: publishCommand.executable,
      args: [...publishCommand.args],
      timeoutMs: publishCommand.timeoutMs,
      ...(publishCommand.env === undefined ? {} : { env: { ...publishCommand.env } }),
    };
    return {
      ...rest,
      sourcePath,
      ...(pushBranch === undefined ? {} : { pushBranch }),
      ...(pushEnv === undefined ? {} : { pushEnv }),
      ...(normalizedPublish === undefined ? {} : { publishCommand: normalizedPublish }),
      allowedRoots: project.allowedRoots.map(normalizeRoot),
      commands: project.commands.map((command) => {
        const { env: commandEnv, ...rest } = command;
        return { ...rest, args: [...command.args], ...(commandEnv ? { env: { ...commandEnv } } : {}) };
      }),
      ...(model ? { model: { provider: model.provider, name: model.name } } : {}),
    };
  });
  return {
    rootDir,
    projectsPath,
    controlDir,
    dataDir,
    workDir: resolve(deploymentRoot, "work"),
    evidenceDir: resolve(dataDir, "evidence"),
    webDistDir: resolve(rootDir, "apps/web/dist"),
    host: "127.0.0.1",
    port: envPort(env, "PI_SUPERAGENT_PORT", 4317),
    brokerPort: envPort(env, "PI_SUPERAGENT_BROKER_PORT", 4318),
    upstreamTimeoutMs: envUpstreamTimeoutMs(env),
    workerSlots: envWorkerSlots(env),
    workerPipe: envWorkerPipe(env),
    piCliPath: env.PI_SUPERAGENT_PI_CLI ?? "C:\\PiSuperAgent\\runtime\\pi-1.5.2\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js",
    codexCliPath: env.PI_SUPERAGENT_CODEX_CLI ?? "codex",
    codexHomePath: env.PI_SUPERAGENT_CODEX_HOME ?? resolve(deploymentRoot, "control/codex"),
    gateExtensionPath: env.PI_SUPERAGENT_GATE ?? resolve(rootDir, "apps/worker-agent/dist/boundary-gate.js"),
    soulPath: resolve(rootDir, "config/SOUL.md"),
    authFile: resolve(controlDir, "agent/auth.json"),
    nodeExecutable: env.PI_SUPERAGENT_NODE ?? process.execPath,
    gitExecutable: env.PI_SUPERAGENT_GIT ?? "git",
    powerShellExecutable: env.PI_SUPERAGENT_POWERSHELL ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    aclScriptPath: resolve(rootDir, "apps/worker-agent/scripts/configure-acl.ps1"),
    workerHome: env.PI_SUPERAGENT_WORKER_HOME ?? "C:\\Users\\pi-worker",
    workerSid: env.PI_SUPERAGENT_WORKER_SID ?? null,
    executorProfiles,
    defaultRootProfile,
    defaultDelegatedProfile,
    reviewerProfile,
    projects,
    hindsight: envHindsight(env),
    assistantHomeV2: envAssistantHomeV2(env),
    workerEnvironment: {
      // WindowsPowerShell\v1.0 must be on the scoped PATH: the Worker spawns
      // PowerShell by name and Pi's powershell tool resolves it through PATH.
      // The separator has to match the platform the Worker actually runs on. It was
      // hard-coded as ';' for Windows, which on the Linux acceptance host made
      // resolveExecutable search a directory literally named
      // "/home/operator/toolchain/bin;C" - the exact error T-20261201-3047C29C hit after
      // its Mandate was confirmed, and the same platform-assumption family as
      // CARD-CTL-A49-PLATFORM-DEPENDENCE (npm assumed beside process.execPath).
      // The Windows entries are harmless on Linux: path.join drops them, and
      // resolveExecutable skips directories that do not exist.
      PATH: env.PI_SUPERAGENT_WORKER_PATH ?? [
        dirname(env.PI_SUPERAGENT_NODE ?? process.execPath),
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
        "C:\\Windows\\System32",
        "C:\\Windows",
      ].join(path.delimiter),
      PATHEXT: env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
      SYSTEMROOT: env.SystemRoot ?? "C:\\Windows",
      COMSPEC: env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    },
  };
}

export function defaultRootDir(): string {
  return resolve(fileURLToPath(new URL("../../../", import.meta.url)));
}
