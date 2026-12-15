import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const nodeExecutable = argument("node");
const runnerPath = argument("runner");
const requestPath = argument("request");
if (!nodeExecutable || !runnerPath || !requestPath) {
  process.stderr.write("usage: verification-job.mjs --node <path> --runner <path> --request <path>\n");
  process.exitCode = 2;
} else {
  const request = JSON.parse(readFileSync(requestPath, "utf8"));
  const timeoutMs = Math.min(Math.max(Number(request.timeoutMs) || 30000, 1000), 300000);
  const child = spawn(nodeExecutable, [runnerPath, requestPath], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${Buffer.from(chunk).toString("utf8")}`.slice(-16000);
  });
  let timedOut = false;
  const killTree = (signal) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killTree("SIGTERM");
    setTimeout(() => killTree("SIGKILL"), 1000).unref();
  }, timeoutMs);
  timer.unref();
  const stopOnSignal = () => {
    killTree("SIGTERM");
    setTimeout(() => killTree("SIGKILL"), 1000).unref();
  };
  process.once("SIGTERM", stopOnSignal);
  process.once("SIGINT", stopOnSignal);
  child.once("error", () => finish(null, true));
  child.once("close", (code) => finish(code, timedOut));

  function finish(exitCode, timeout) {
    clearTimeout(timer);
    killTree("SIGKILL");
    process.removeListener("SIGTERM", stopOnSignal);
    process.removeListener("SIGINT", stopOnSignal);
    let result = {};
    try {
      if (existsSync(request.responsePath)) {
        result = JSON.parse(readFileSync(request.responsePath, "utf8"));
      }
    } catch {
      result = { output: `Verification result record is unreadable: ${stderr}` };
    }
    const response = {
      exitCode: result.exitCode ?? (timeout ? 124 : exitCode),
      output: typeof result.output === "string" ? result.output
        : timeout ? "Verification timed out; POSIX process group terminated."
        : `Verification produced no result record.${stderr ? ` ${stderr}` : ""}`,
      endedAt: result.endedAt ?? new Date().toISOString(),
      timedOut: timeout,
    };
    process.stdout.write(`${JSON.stringify(response)}\n`);
    process.exitCode = 0;
  }
}
