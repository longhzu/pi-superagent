import { spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface JobHostInvocation {
  executable: string;
  args: string[];
  detached: boolean;
}

const windows = process.platform === "win32";

export function scriptPath(moduleDirectory: string | URL, base: string): string {
  const extension = windows ? "ps1" : "mjs";
  return fileURLToPath(new URL(`../scripts/${base}.${extension}`, moduleDirectory));
}

export function verificationInvocation(input: {
  windowsExecutable: string;
  nodeExecutable: string;
  script: string;
  runner: string;
  requestPath: string;
}): JobHostInvocation {
  if (windows) {
    return {
      executable: input.windowsExecutable,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        input.script,
        "-NodePath",
        process.execPath,
        "-RunnerPath",
        input.runner,
        "-RequestPath",
        input.requestPath,
      ],
      detached: false,
    };
  }
  return {
    executable: input.nodeExecutable,
    args: [
      input.script,
      "--node",
      process.execPath,
      "--runner",
      input.runner,
      "--request",
      input.requestPath,
    ],
    detached: true,
  };
}

export function rpcInvocation(input: {
  windowsExecutable: string;
  nodeExecutable: string;
  script: string;
  cli: string;
  workspace: string;
  argumentJson: string;
}): JobHostInvocation {
  if (windows) {
    return {
      executable: input.windowsExecutable,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        input.script,
        "-NodePath",
        input.nodeExecutable,
        "-CliPath",
        input.cli,
        "-Workspace",
        input.workspace,
        "-ArgumentJson",
        input.argumentJson,
      ],
      detached: false,
    };
  }
  return {
    executable: input.nodeExecutable,
    args: [
      input.script,
      "--node",
      input.nodeExecutable,
      "--cli",
      input.cli,
      "--workspace",
      input.workspace,
      "--args",
      input.argumentJson,
    ],
    detached: true,
  };
}

export function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (windows) {
    const flags = ["/T", "/F"];
    spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), [
      "/PID", String(child.pid), ...flags,
    ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

export async function forceTerminateProcessTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once("exit", finish);
    child.once("close", finish);
  });
  terminateProcessTree(child, "SIGTERM");
  if (await Promise.race([
    exited.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 10_000)),
  ])) return;
  terminateProcessTree(child, "SIGKILL");
  await Promise.race([
    exited,
    new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
  ]);
}
