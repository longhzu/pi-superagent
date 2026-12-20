import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const exec = promisify(execFile);

export function cleanGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: base.PATH ?? "",
    SystemRoot: base.SystemRoot,
    COMSPEC: base.ComSpec,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: " ",
    SSH_ASKPASS: " ",
    GIT_CONFIG_NOSYSTEM: "1",
    LC_ALL: "C.UTF-8",
  };
}

/**
 * Keep inherited Git control variables out while preserving the normal OS/user config locations.
 * Review diffs need the same EOL/attribute semantics as the checkout Git created; otherwise a
 * CRLF checkout on Windows looks dirty when system/global `core.autocrlf` is intentionally hidden.
 */
export function gitConfigEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanGitEnv(base);
  delete env.GIT_CONFIG_NOSYSTEM;
  for (const key of [
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "XDG_CONFIG_HOME",
  ]) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export async function runGit(
  executable: string,
  cwd: string,
  args: string[],
  env = cleanGitEnv(),
  options: { trim?: boolean } = {},
): Promise<string> {
  const result = await exec(executable, [
    "--no-optional-locks",
    "-c", "core.hooksPath=NUL",
    "-c", "credential.helper=",
    "-c", "diff.external=",
    "-c", "core.fsmonitor=false",
    ...args,
  ], { cwd, env, windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" });
  return options.trim === false ? result.stdout : result.stdout.trim();
}

export function emptyDirectory(root: string): string {
  return path.join(root, ".empty-git-hooks");
}
