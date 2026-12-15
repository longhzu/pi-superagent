import { spawn } from "node:child_process";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const nodeExecutable = argument("node");
const cliPath = argument("cli");
const workspace = argument("workspace");
const argumentJson = argument("args");
if (!nodeExecutable || !cliPath || !workspace || argumentJson === undefined) {
  process.stderr.write(
    "usage: rpc-job-host.mjs --node <path> --cli <path> --workspace <path> --args <json-array>\n",
  );
  process.exitCode = 2;
} else {
  const childArguments = JSON.parse(argumentJson);
  if (!Array.isArray(childArguments) || childArguments.some((value) => typeof value !== "string")) {
    throw new Error("RPC host arguments must be a JSON array of strings.");
  }
  const child = spawn(nodeExecutable, [cliPath, ...childArguments], {
    cwd: workspace,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const killTree = (signal) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  process.stdin.pipe(child.stdin);
  let childClosed = false;
  child.once("close", () => { childClosed = true; });
  process.stdin.on("end", () => {
    child.stdin?.end();
    setTimeout(() => {
      if (!childClosed) killTree("SIGTERM");
    }, 250).unref();
    setTimeout(() => {
      if (!childClosed) killTree("SIGKILL");
    }, 5000).unref();
  });
  const stop = () => killTree("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  child.once("close", (code) => {
    killTree("SIGKILL");
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    process.exitCode = code ?? 1;
  });
  child.once("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
