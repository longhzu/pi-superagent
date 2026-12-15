import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { canonicalJson, type CommandTemplate, type Mandate, type ProjectPolicy, sha256 } from "@superagent/contracts";
import type { SuperAgentConfig } from "../config.js";
import { isPathAllowed } from "../domain/policy.js";
import { cleanGitEnv, runGit } from "./git.js";
import { buildManifest, diffManifests, isSensitiveRelative } from "./manifest.js";

export interface RuntimeManifestEntry {
  commandId: string; executablePath: string; executableSha256: string; cwd: string;
  environmentDigest: string; scriptDigest: string; scriptPaths: string[];
}

export interface AgentWorkspaceChanges {
  baselineDigest: string;
  workspaceDigest: string;
  changed: string[];
  deleted: string[];
}

export interface AgentMergeResult extends AgentWorkspaceChanges {
  parentBeforeDigest: string;
  parentAfterDigest: string;
}

function resolveExecutable(executable: string, env: NodeJS.ProcessEnv): string {
  if (path.isAbsolute(executable)) return path.resolve(executable);
  const extensions = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  const hasExtension = Boolean(path.extname(executable));
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    for (const extension of hasExtension ? [""] : extensions) {
      const candidate = path.join(directory, `${executable}${extension.toLowerCase()}`);
      if (existsSync(candidate) && lstatSync(candidate).isFile()) return path.resolve(candidate);
      const upper = path.join(directory, `${executable}${extension.toUpperCase()}`);
      if (existsSync(upper) && lstatSync(upper).isFile()) return path.resolve(upper);
    }
  }
  throw new Error(`Executable not found in the pinned PATH: ${executable}`);
}

function relatedScripts(command: CommandTemplate, cwd: string): string[] {
  const executable = path.basename(command.executable).toLowerCase();
  const files = new Set<string>();
  if (["npm", "npm.cmd", "npx", "npx.cmd"].includes(executable)) files.add(path.join(cwd, "package.json"));
  if (["node", "node.exe"].includes(executable)) {
    for (const arg of command.args) {
      if (/^[a-zA-Z0-9_.\\/:-]+\.[cm]?js$/.test(arg)) {
        const candidate = path.resolve(cwd, arg);
        if (candidate.startsWith(`${path.resolve(cwd)}${path.sep}`) && existsSync(candidate)) files.add(candidate);
      }
    }
  }
  return [...files].sort();
}

function scriptsDigest(paths: string[]): string {
  const hash = createHash("sha256");
  for (const filePath of paths) hash.update(filePath).update("\0").update(readFileSync(filePath)).update("\0");
  return hash.digest("hex");
}

export class WorkspaceManager {
  constructor(private readonly config: SuperAgentConfig) {}

  private async setAcl(target: string, mode: "Private" | "Read" | "Modify"): Promise<void> {
    if (!this.config.workerSid) return;
    if (process.platform !== "win32") throw new Error("Worker SID ACL mode is only supported on Windows.");
    await promisify(execFile)(this.config.powerShellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.config.aclScriptPath,
      "-Path", target, "-WorkerSid", this.config.workerSid, "-Mode", mode,
    ], {
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "C:\\Windows", COMSPEC: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe" },
      windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024,
    });
  }

  async baseCommit(project: ProjectPolicy): Promise<string> {
    const value = await runGit(this.config.gitExecutable, project.sourcePath, ["-C", project.sourcePath, "rev-parse", "HEAD"]);
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)) throw new Error("Registered repository did not return a full base commit.");
    return value;
  }

  workerPath(ticketId: string): string { return path.join(this.config.workDir, ticketId, "workspace"); }
  workerPathFor(ticketId: string): string { return this.workerPath(ticketId); }
  agentPath(ticketId: string, agentNodeId: string): string {
    return path.join(this.config.workDir, ticketId, "agents", agentNodeId, "workspace");
  }
  finalPath(ticketId: string): string { return path.join(this.config.controlDir, "final", ticketId); }
  verificationPath(ticketId: string, checkRunId: string): string { return path.join(this.config.workDir, ticketId, `verify-${checkRunId}`); }

  async prepare(mandate: Mandate, project: ProjectPolicy): Promise<{ workspacePath: string; mandatePath: string; runtimePath: string; workspaceDigest: string }> {
    const workspacePath = this.workerPath(mandate.ticketId);
    if (existsSync(workspacePath)) throw new Error("Worker workspace already exists; resume must reuse its recorded digest.");
    await this.cleanClone(project.sourcePath, mandate.contract.baseCommit, workspacePath, `task/${mandate.ticketId}`);
    const manifest = buildManifest(workspacePath);
    const exportDir = path.join(this.config.controlDir, "exports", mandate.ticketId);
    mkdirSync(exportDir, { recursive: true });
    const mandatePath = path.join(exportDir, "mandate.json");
    const runtimePath = path.join(exportDir, "commands.json");
    writeFileSync(mandatePath, `${canonicalJson(mandate)}\n`, { encoding: "utf8", mode: 0o600 });
    const runtime = this.runtimeManifest(mandate.contract.commands, workspacePath);
    writeFileSync(runtimePath, `${canonicalJson(runtime)}\n`, { encoding: "utf8", mode: 0o600 });
    await this.setAcl(path.dirname(workspacePath), "Private");
    await this.setAcl(workspacePath, "Modify");
    await this.setAcl(exportDir, "Read");
    return { workspacePath, mandatePath, runtimePath, workspaceDigest: manifest.digest };
  }

  /**
   * Inspect a workspace directory that exists on disk but was never registered in any Assignment, and report
   * whether it is safe to remove. "Safe" means all three of: the directory is a real Git work tree, `git status`
   * is completely clean, and HEAD equals the Mandate's baseCommit. Anything else is reported with a refusal
   * reason so the caller can surface it instead of guessing.
   *
   * Raised by the second-interruption incident on T-20261201-3047C29C: prepare() created a clean clone, then the
   * Worker PATH separator bug interrupted the Assignment before its digest was recorded. The next re-dispatch
   * hit prepare()'s existsSync guard and deadlocked. Without this inspection there is no honest way out.
   */
  async inspectOrphanWorkspace(mandate: Mandate, workspacePath: string): Promise<{
    exists: boolean; clean: boolean; headMatchesBase: boolean;
    head: string | null; changedFiles: string[]; reason: string;
  }> {
    if (!existsSync(workspacePath)) return { exists: false, clean: false, headMatchesBase: false, head: null, changedFiles: [], reason: "Workspace directory does not exist." };
    const gitDir = path.join(workspacePath, ".git");
    if (!existsSync(gitDir) || !lstatSync(gitDir).isDirectory()) {
      return { exists: true, clean: false, headMatchesBase: false, head: null, changedFiles: [], reason: "Workspace directory exists but has no .git directory; refusing to remove an unrecognised tree." };
    }
    const runGit = (args: string[]) => {
      try {
        const result = execFileSync(this.config.gitExecutable, ["-C", workspacePath, ...args], { encoding: "utf8", timeout: 30_000 });
        return result.trim();
      } catch (error) {
        throw new Error(`Git inspection failed in ${workspacePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const head = runGit(["rev-parse", "HEAD"]);
    const statusOutput = runGit(["status", "--porcelain"]);
    const changedFiles = statusOutput.split("\n").filter((line) => line.trim() !== "");
    const clean = changedFiles.length === 0;
    const headMatchesBase = head === mandate.contract.baseCommit;
    let reason: string;
    if (!clean) {
      reason = `Workspace has ${changedFiles.length} uncommitted change(s); refusing to remove.`;
    } else if (!headMatchesBase) {
      reason = `Workspace HEAD ${head.slice(0, 12)} does not match Mandate baseCommit ${mandate.contract.baseCommit.slice(0, 12)}; refusing to remove.`;
    } else {
      reason = "Clean clone at Mandate baseCommit; safe to remove for a fresh first start.";
    }
    return { exists: true, clean, headMatchesBase, head, changedFiles, reason };
  }

  /** Remove an orphan workspace directory that inspectOrphanWorkspace has verified as safe. */
  removeOrphanWorkspace(workspacePath: string): void {
    rmSync(workspacePath, { recursive: true, force: true });
  }

  async resume(mandate: Mandate, workspacePath: string, expectedDigest: string): Promise<{ workspacePath: string; mandatePath: string; runtimePath: string; workspaceDigest: string }> {
    if (path.resolve(workspacePath) !== path.resolve(this.workerPath(mandate.ticketId))) throw new Error("Resume workspace is not the registered Ticket workspace.");
    const actual = buildManifest(workspacePath);
    if (actual.digest !== expectedDigest) throw new Error("Workspace changed after interruption; automatic resume is denied.");
    const exportDir = path.join(this.config.controlDir, "exports", mandate.ticketId);
    mkdirSync(exportDir, { recursive: true });
    const mandatePath = path.join(exportDir, "mandate.json");
    const runtimePath = path.join(exportDir, "commands.json");
    writeFileSync(mandatePath, `${canonicalJson(mandate)}\n`, { encoding: "utf8", mode: 0o600 });
    writeFileSync(runtimePath, `${canonicalJson(this.runtimeManifest(mandate.contract.commands, workspacePath))}\n`, { encoding: "utf8", mode: 0o600 });
    await this.setAcl(path.dirname(workspacePath), "Private");
    await this.setAcl(workspacePath, "Modify");
    await this.setAcl(exportDir, "Read");
    return { workspacePath, mandatePath, runtimePath, workspaceDigest: actual.digest };
  }

  async prepareAgentWorkspace(
    mandate: Mandate,
    project: ProjectPolicy,
    agentNodeId: string,
    options?: {
      parentAgentId?: string | null;
      parentWorkspacePath?: string;
      allowedRoots?: string[];
    },
  ): Promise<{
    workspacePath: string; mandatePath: string; runtimePath: string; workspaceDigest: string; baselineHead: string;
  }> {
    const workspacePath = this.agentPath(mandate.ticketId, agentNodeId);
    if (existsSync(workspacePath)) throw new Error("Agent workspace already exists.");
    await this.cleanClone(project.sourcePath, mandate.contract.baseCommit, workspacePath, `agent/${agentNodeId}`);
    if (options?.parentWorkspacePath) {
      this.assertManagedParentWorkspace(
        mandate.ticketId,
        options.parentAgentId ?? null,
        options.parentAgentId == null,
        options.parentWorkspacePath,
      );
      const current = buildManifest(workspacePath);
      const parent = buildManifest(options.parentWorkspacePath);
      const { changed, deleted } = diffManifests(current, parent);
      const allowedRoots = options.allowedRoots ?? mandate.contract.allowedRoots;
      for (const relative of [...changed, ...deleted]) {
        if (isSensitiveRelative(relative) || !isPathAllowed(relative, allowedRoots)) {
          throw new Error(`AGENT_CHECKPOINT_PATH_REJECTED: ${relative}`);
        }
      }
      for (const relative of deleted) rmSync(path.join(workspacePath, relative), { force: true });
      for (const relative of changed) {
        const source = path.join(options.parentWorkspacePath, relative);
        const destination = path.join(workspacePath, relative);
        if (!lstatSync(source).isFile()) throw new Error(`AGENT_CHECKPOINT_NON_REGULAR_FILE: ${relative}`);
        mkdirSync(path.dirname(destination), { recursive: true });
        copyFileSync(source, destination);
      }
    }
    const manifest = buildManifest(workspacePath);
    const exportDir = path.join(this.config.controlDir, "exports", mandate.ticketId, "agents", agentNodeId);
    mkdirSync(exportDir, { recursive: true });
    const mandatePath = path.join(exportDir, "mandate.json");
    const runtimePath = path.join(exportDir, "commands.json");
    writeFileSync(mandatePath, `${canonicalJson(mandate)}\n`, { encoding: "utf8", mode: 0o600 });
    const baselineManifestPath = this.agentBaselineManifestPath(mandate.ticketId, agentNodeId);
    mkdirSync(path.dirname(baselineManifestPath), { recursive: true });
    writeFileSync(baselineManifestPath, `${canonicalJson(manifest)}\n`, { encoding: "utf8", mode: 0o600 });
    const runtime = this.runtimeManifest(mandate.contract.commands, workspacePath);
    writeFileSync(runtimePath, `${canonicalJson(runtime)}\n`, { encoding: "utf8", mode: 0o600 });
    await this.setAcl(path.dirname(workspacePath), "Private");
    await this.setAcl(workspacePath, "Modify");
    await this.setAcl(exportDir, "Read");
    return {
      workspacePath, mandatePath, runtimePath, workspaceDigest: manifest.digest,
      baselineHead: mandate.contract.baseCommit,
    };
  }

  async agentWorkspaceChanges(input: {
    ticketId: string;
    agentNodeId: string;
    workspacePath: string;
  }): Promise<AgentWorkspaceChanges> {
    this.assertManagedAgentWorkspace(input.ticketId, input.agentNodeId, input.workspacePath);
    const baseline = this.readAgentBaseline(input.ticketId, input.agentNodeId);
    const actual = buildManifest(input.workspacePath);
    const { changed, deleted } = diffManifests(baseline, actual);
    return { baselineDigest: baseline.digest, workspaceDigest: actual.digest, changed, deleted };
  }

  async rootWorkspaceDigest(input: {
    ticketId: string;
    workspacePath: string;
  }): Promise<string> {
    const expected = this.workerPath(input.ticketId);
    if (path.resolve(input.workspacePath) !== path.resolve(expected)) {
      throw new Error("AGENT_ROOT_WORKSPACE_PATH_BINDING");
    }
    return buildManifest(input.workspacePath).digest;
  }

  async mergeAgentChanges(input: {
    ticketId: string;
    agentNodeId: string;
    parentAgentId: string | null;
    parentIsRoot: boolean;
    childWorkspacePath: string;
    parentWorkspacePath: string;
    allowedRoots: string[];
  }): Promise<AgentMergeResult> {
    this.assertManagedAgentWorkspace(input.ticketId, input.agentNodeId, input.childWorkspacePath);
    this.assertManagedParentWorkspace(input.ticketId, input.parentAgentId, input.parentIsRoot, input.parentWorkspacePath);
    const baseline = this.readAgentBaseline(input.ticketId, input.agentNodeId);
    const child = buildManifest(input.childWorkspacePath);
    const parent = buildManifest(input.parentWorkspacePath);
    const changes = diffManifests(baseline, child);
    const paths = [...changes.changed, ...changes.deleted];
    for (const relative of paths) {
      try {
        if (isSensitiveRelative(relative) || !isPathAllowed(relative, input.allowedRoots)) {
          throw new Error("not allowed");
        }
      } catch {
        throw new Error(`AGENT_MERGE_PATH_REJECTED: ${relative}`);
      }
    }

    const baselineFiles = new Map(baseline.files.map((entry) => [entry.path, entry]));
    const childFiles = new Map(child.files.map((entry) => [entry.path, entry]));
    const parentFiles = new Map(parent.files.map((entry) => [entry.path, entry]));
    const applyChanged: string[] = [];
    const applyDeleted: string[] = [];

    for (const relative of changes.changed) {
      const before = baselineFiles.get(relative)?.sha256;
      const parentHash = parentFiles.get(relative)?.sha256;
      const childHash = childFiles.get(relative)!.sha256;
      if (parentHash === childHash) continue;
      if ((before && parentHash !== before) || (!before && parentHash !== undefined)) {
        throw new Error(`AGENT_MERGE_CONFLICT: ${relative}`);
      }
      applyChanged.push(relative);
    }
    for (const relative of changes.deleted) {
      const before = baselineFiles.get(relative)?.sha256;
      const parentHash = parentFiles.get(relative)?.sha256;
      if (parentHash === undefined) continue;
      if (parentHash !== before) throw new Error(`AGENT_MERGE_CONFLICT: ${relative}`);
      applyDeleted.push(relative);
    }

    const expectedFiles = new Map(parentFiles);
    for (const relative of applyChanged) expectedFiles.set(relative, childFiles.get(relative)!);
    for (const relative of applyDeleted) expectedFiles.delete(relative);
    const expectedDigest = sha256(canonicalJson([...expectedFiles.values()].sort((a, b) => a.path.localeCompare(b.path))));
    const backupDir = path.join(this.config.controlDir, "merges", input.ticketId, `${input.agentNodeId}-${randomUUID()}`);
    const backups = new Map<string, boolean>();
    for (const relative of [...applyChanged, ...applyDeleted]) {
      const destination = path.join(input.parentWorkspacePath, relative);
      const existed = existsSync(destination);
      backups.set(relative, existed);
      if (!existed) continue;
      if (!lstatSync(destination).isFile()) throw new Error(`AGENT_MERGE_NON_REGULAR_FILE: ${relative}`);
      const backup = path.join(backupDir, relative);
      mkdirSync(path.dirname(backup), { recursive: true });
      copyFileSync(destination, backup);
    }

    try {
      for (const relative of applyDeleted) rmSync(path.join(input.parentWorkspacePath, relative), { force: true });
      for (const relative of applyChanged) {
        const source = path.join(input.childWorkspacePath, relative);
        const destination = path.join(input.parentWorkspacePath, relative);
        if (!lstatSync(source).isFile()) throw new Error(`AGENT_MERGE_NON_REGULAR_FILE: ${relative}`);
        mkdirSync(path.dirname(destination), { recursive: true });
        copyFileSync(source, destination);
      }
      const merged = buildManifest(input.parentWorkspacePath);
      if (merged.digest !== expectedDigest) throw new Error("AGENT_MERGE_CONCURRENT_CHANGE");
      if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true });
      return {
        baselineDigest: baseline.digest,
        workspaceDigest: child.digest,
        parentBeforeDigest: parent.digest,
        parentAfterDigest: merged.digest,
        changed: changes.changed,
        deleted: changes.deleted,
      };
    } catch (error) {
      for (const [relative, existed] of backups) {
        const destination = path.join(input.parentWorkspacePath, relative);
        if (existed) {
          mkdirSync(path.dirname(destination), { recursive: true });
          copyFileSync(path.join(backupDir, relative), destination);
        } else {
          rmSync(destination, { force: true });
        }
      }
      if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true });
      throw error;
    }
  }

  runtimeManifest(commands: CommandTemplate[], cwd: string): RuntimeManifestEntry[] {
    return commands.map((command) => {
      const executablePath = resolveExecutable(command.executable, this.config.workerEnvironment);
      const scriptPaths = relatedScripts(command, cwd);
      const environment: Record<string, string> = {};
      const names = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", ...Object.keys(command.env ?? {})]);
      for (const name of [...names].sort()) environment[name] = command.env?.[name] ?? this.config.workerEnvironment[name] ?? "";
      return {
        commandId: command.id, executablePath, executableSha256: sha256(readFileSync(executablePath)), cwd,
        environmentDigest: sha256(canonicalJson(environment)), scriptDigest: scriptsDigest(scriptPaths), scriptPaths,
      };
    });
  }

  async createCandidate(mandate: Mandate, project: ProjectPolicy): Promise<{
    finalPath: string; finalHead: string; finalTree: string; changed: string[]; deleted: string[]; workspaceDigest: string;
  }> {
    const worker = this.workerPath(mandate.ticketId);
    const finalPath = this.finalPath(mandate.ticketId);
    const workerManifest = buildManifest(worker);
    if (existsSync(finalPath)) {
      const rejectedHead = await runGit(this.config.gitExecutable, finalPath, ["-C", finalPath, "rev-parse", "HEAD"]);
      renameSync(finalPath, `${finalPath}.rejected-${rejectedHead.slice(0, 12)}-${randomUUID()}`);
    }
    await this.cleanClone(project.sourcePath, mandate.contract.baseCommit, finalPath, `task/${mandate.ticketId}`);
    const baseManifest = buildManifest(finalPath);
    const { changed, deleted } = diffManifests(baseManifest, workerManifest);
    for (const relative of [...changed, ...deleted]) {
      if (isSensitiveRelative(relative) || !isPathAllowed(relative, mandate.contract.allowedRoots)) {
        throw new Error(`Changed path is outside the Mandate: ${relative}`);
      }
    }
    for (const relative of deleted) rmSync(path.join(finalPath, relative), { force: true });
    for (const relative of changed) {
      const source = path.join(worker, relative);
      const destination = path.join(finalPath, relative);
      if (!lstatSync(source).isFile()) throw new Error(`Only regular files can be delivered: ${relative}`);
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
    if (changed.length || deleted.length) {
      const paths = [...changed, ...deleted];
      await runGit(this.config.gitExecutable, finalPath, ["-C", finalPath, "add", "--", ...paths]);
      const authorEnv = {
        ...cleanGitEnv(),
        GIT_AUTHOR_NAME: "Pi SuperAgent", GIT_AUTHOR_EMAIL: "superagent@localhost",
        GIT_COMMITTER_NAME: "Pi SuperAgent", GIT_COMMITTER_EMAIL: "superagent@localhost",
      };
      await runGit(this.config.gitExecutable, finalPath, [
        "-C", finalPath, "-c", "user.name=Pi SuperAgent", "-c", "user.email=superagent@localhost",
        "-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `SuperAgent ${mandate.ticketId}`,
      ], authorEnv);
    }
    const finalHead = await runGit(this.config.gitExecutable, finalPath, ["-C", finalPath, "rev-parse", "HEAD"]);
    const finalTree = await runGit(this.config.gitExecutable, finalPath, ["-C", finalPath, "rev-parse", "HEAD^{tree}"]);
    const after = buildManifest(finalPath);
    if (after.digest !== workerManifest.digest) throw new Error("Clean final clone does not match the independently compared Worker manifest.");
    return { finalPath, finalHead, finalTree, changed, deleted, workspaceDigest: workerManifest.digest };
  }

  async createVerification(ticketId: string, finalHead: string, checkRunId: string): Promise<string> {
    const verification = this.verificationPath(ticketId, checkRunId);
    await this.cleanClone(this.finalPath(ticketId), finalHead, verification, `verify/${ticketId}`);
    await this.setAcl(verification, "Modify");
    return verification;
  }

  async lockVerificationForReview(verificationPath: string): Promise<void> {
    await this.setAcl(verificationPath, "Read");
  }

  private async cleanClone(sourcePath: string, commit: string, destination: string, branch: string): Promise<void> {
    if (existsSync(destination)) throw new Error(`Clone destination already exists: ${destination}`);
    mkdirSync(path.dirname(destination), { recursive: true });
    await runGit(this.config.gitExecutable, path.dirname(destination), [
      "-c", "protocol.file.allow=always", "clone", "--no-hardlinks", "--no-checkout", "--template=", sourcePath, destination,
    ]);
    const gitFile = path.join(destination, ".git");
    if (!existsSync(gitFile) || !lstatSync(gitFile).isDirectory()) throw new Error("A linked worktree or external Git directory is not accepted.");
    await runGit(this.config.gitExecutable, destination, ["-C", destination, "remote", "remove", "origin"]);
    await runGit(this.config.gitExecutable, destination, ["-C", destination, "checkout", "--no-guess", "-b", branch, commit]);
    buildManifest(destination);
  }

  private agentBaselineManifestPath(ticketId: string, agentNodeId: string): string {
    return path.join(this.config.controlDir, "metadata", "agents", ticketId, agentNodeId, "baseline-manifest.json");
  }

  private readAgentBaseline(ticketId: string, agentNodeId: string) {
    const baselinePath = this.agentBaselineManifestPath(ticketId, agentNodeId);
    if (!existsSync(baselinePath)) throw new Error("AGENT_BASELINE_MANIFEST_MISSING");
    const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as {
      files?: Array<{ path: string; sha256: string; size: number }>;
      digest?: string;
    };
    if (!Array.isArray(parsed.files) || typeof parsed.digest !== "string") throw new Error("AGENT_BASELINE_MANIFEST_INVALID");
    const files = parsed.files.map((entry) => {
      if (!entry || typeof entry.path !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
          !Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new Error("AGENT_BASELINE_MANIFEST_INVALID");
      }
      try {
        if (!isPathAllowed(entry.path, [entry.path])) throw new Error("invalid");
      } catch {
        throw new Error("AGENT_BASELINE_MANIFEST_INVALID");
      }
      return { path: entry.path, sha256: entry.sha256, size: entry.size };
    }).sort((a, b) => a.path.localeCompare(b.path));
    const digest = sha256(canonicalJson(files));
    if (digest !== parsed.digest) throw new Error("AGENT_BASELINE_MANIFEST_TAMPERED");
    return { files, digest };
  }

  private assertManagedAgentWorkspace(ticketId: string, agentNodeId: string, workspacePath: string): void {
    if (path.resolve(workspacePath) !== path.resolve(this.agentPath(ticketId, agentNodeId))) {
      throw new Error("AGENT_WORKSPACE_PATH_BINDING");
    }
  }

  private assertManagedParentWorkspace(
    ticketId: string,
    parentAgentId: string | null,
    parentIsRoot: boolean,
    workspacePath: string,
  ): void {
    if (!parentIsRoot && !parentAgentId) throw new Error("AGENT_PARENT_WORKSPACE_BINDING");
    const expected = parentIsRoot ? this.workerPath(ticketId) : this.agentPath(ticketId, parentAgentId!);
    if (path.resolve(workspacePath) !== path.resolve(expected)) throw new Error("AGENT_PARENT_WORKSPACE_BINDING");
  }

  changedFiles(ticketId: string): string[] {
    const finalPath = this.finalPath(ticketId);
    if (!existsSync(finalPath)) return [];
    const walk = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === ".git") return [];
      const absolute = path.join(directory, entry.name);
      return entry.isDirectory() ? walk(absolute) : [path.relative(finalPath, absolute).replaceAll("\\", "/")];
    });
    return walk(finalPath);
  }

  async changedFilesIn(workspacePath: string): Promise<string[]> {
    const output = await runGit(this.config.gitExecutable, workspacePath, [
      "-C", workspacePath, "status", "--porcelain=v1", "-z", "--untracked-files=all",
    ], undefined, { trim: false });
    const changed: string[] = [];
    const entries = output.split("\0");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (!entry) continue;
      if (entry.length < 4) throw new Error("Git returned an invalid porcelain status entry.");
      changed.push(entry.slice(3).replaceAll("\\", "/"));
      if (/[RC]/.test(entry.slice(0, 2))) index += 1;
    }
    return changed.sort();
  }

  async finalDiff(ticketId: string, baseCommit: string, finalHead: string): Promise<string> {
    return await runGit(this.config.gitExecutable, this.finalPath(ticketId), [
      "-C", this.finalPath(ticketId), "diff", "--no-ext-diff", "--no-textconv", "--binary", baseCommit, finalHead,
    ]);
  }

  async assertFinalUnchanged(ticketId: string, expectedHead: string, expectedTree: string, expectedDigest?: string): Promise<void> {
    const finalPath = this.finalPath(ticketId);
    const head = await runGit(this.config.gitExecutable, finalPath, ["-C", finalPath, "rev-parse", "HEAD"]);
    const tree = await runGit(this.config.gitExecutable, finalPath, ["-C", finalPath, "rev-parse", "HEAD^{tree}"]);
    if (head !== expectedHead || tree !== expectedTree) throw new Error("Final HEAD/tree changed; old evidence and review are invalid.");
    if (expectedDigest && buildManifest(finalPath).digest !== expectedDigest) throw new Error("Final workspace content changed; old evidence and review are invalid.");
  }
}
