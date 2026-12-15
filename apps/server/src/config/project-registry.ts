import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import type { CommandTemplate, ProjectPolicy } from "@superagent/contracts";
import { projectInputSchema, type SuperAgentConfig } from "../config.js";
import { normalizeRoot, validateCommandTemplate } from "../domain/policy.js";
import { runGit } from "../workspace/git.js";

export class ProjectRegistry {
  constructor(private readonly config: SuperAgentConfig) {}

  async register(value: unknown): Promise<ProjectPolicy> {
    const parsed = projectInputSchema.parse(value);
    if (!path.isAbsolute(parsed.sourcePath)) throw new Error("Repository path must be absolute.");
    const sourcePath = realpathSync.native(parsed.sourcePath);
    if (path.resolve(sourcePath) !== path.resolve(parsed.sourcePath) || lstatSync(parsed.sourcePath).isSymbolicLink()) throw new Error("Repository root cannot be a symlink or reparse path.");
    if (!existsSync(path.join(sourcePath, ".git")) || !lstatSync(path.join(sourcePath, ".git")).isDirectory()) throw new Error("Only an independent local Git repository can be registered.");
    if (this.config.projects.some((project) => project.id === parsed.id || path.resolve(project.sourcePath) === path.resolve(sourcePath))) throw new Error("Project ID or repository is already registered.");
    const allowedRoots = parsed.allowedRoots.map(normalizeRoot);
    for (const root of allowedRoots) {
      const absolute = path.resolve(sourcePath, root);
      if (!absolute.startsWith(`${path.resolve(sourcePath)}${path.sep}`) || !existsSync(absolute) || !lstatSync(absolute).isDirectory()) throw new Error(`Allowed root must be an existing repository directory: ${root}`);
      const relative = path.relative(sourcePath, realpathSync.native(absolute));
      if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Allowed root resolves outside the repository: ${root}`);
    }
    const commands = parsed.commands.map(({ env, ...command }): CommandTemplate => ({
      ...command,
      args: [...command.args],
      ...(env ? { env: { ...env } } : {}),
    }));
    const commandErrors = commands.flatMap(validateCommandTemplate);
    if (commandErrors.length) throw new Error(commandErrors.join("; "));
    if (parsed.publishCommand) {
      const { executable, args } = parsed.publishCommand;
      if (/[\0\r\n]/.test(executable) || args.some((arg) => /[\0\r\n]/.test(arg))) {
        throw new Error("Publish command contains an invalid argument.");
      }
      // The publish executable is configured by the operator, not by a model, so it may invoke a
      // publisher the ordinary command validator rejects. It still has to name an absolute program and
      // is always spawned without a shell, so an argument cannot become a second command.
      if (!path.isAbsolute(executable)) throw new Error("Publish executable must be an absolute path.");
    }
    await runGit(this.config.gitExecutable, sourcePath, ["-C", sourcePath, "rev-parse", "HEAD"]);
    const { model, pushBranch, pushEnv, publishCommand, ...policyFields } = parsed;
    const normalizedPublish = publishCommand === undefined ? undefined : {
      executable: publishCommand.executable,
      args: [...publishCommand.args],
      timeoutMs: publishCommand.timeoutMs,
      ...(publishCommand.env === undefined ? {} : { env: { ...publishCommand.env } }),
    };
    const project: ProjectPolicy = {
      ...policyFields,
      sourcePath,
      allowedRoots,
      commands,
      ...(model ? { model: { provider: model.provider, name: model.name } } : {}),
      ...(pushBranch === undefined ? {} : { pushBranch }),
      ...(pushEnv === undefined ? {} : { pushEnv }),
      ...(normalizedPublish === undefined ? {} : { publishCommand: normalizedPublish }),
    };
    const projects = [...this.config.projects, project];
    mkdirSync(path.dirname(this.config.projectsPath), { recursive: true });
    const temporary = `${this.config.projectsPath}.${process.pid}.tmp`;
    writeFileSync(temporary, stringify({ schemaVersion: "0.1", projects }), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.config.projectsPath);
    this.config.projects.push(project);
    return project;
  }
}
