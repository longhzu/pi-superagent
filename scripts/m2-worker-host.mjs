// POSIX worker-host support for the M2 acceptance harnesses.
//
// The S19-S30 harnesses each embedded a PowerShell + named-pipe spawn, so the whole set could only be
// re-run on one machine against one credential. Every Windows code path in those scripts is left exactly
// as it was; this module only adds the POSIX equivalent, using
// apps/worker-agent/scripts/worker-host.mjs over a Unix socket - the same endpoint and framing that
// scripts/panel-linux-e2e.mjs has already proven out. The Windows Job Object wrapper (rpc-job-host.ps1)
// has no counterpart here on purpose: its only job is process-tree cleanup, and on POSIX the caller owns
// the process group and kills it directly.
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import path from "node:path";

export const IS_WINDOWS = process.platform === "win32";

export function posixWorkerEndpoint(runRoot, endpointName) {
  return path.join(runRoot, `${endpointName}.sock`);
}

/** Starts worker-host.mjs on a Unix socket and mirrors the { child, getOutput } shape the harnesses use. */
export function startPosixWorkerHost({
  productRoot,
  runRoot,
  workerHome,
  nodeExecutable,
  endpointName,
  env = process.env,
  onOutput,
  endpoint,
}) {
  // The caller owns the endpoint path, because the ControlPlane client connects to whatever
  // PI_SUPERAGENT_WORKER_PIPE says. Deriving it here let the two sides disagree, and a path built from
  // the run directory overflowed the kernel's socket-name limit (listen EINVAL) on 2026-11-26.
  const socketPath = endpoint ?? posixWorkerEndpoint(runRoot, endpointName);
  // config.ts enforces a bounded absolute socket path; surfacing the limit here turns a kernel EINVAL
  // into a sentence about what is actually wrong.
  if (Buffer.byteLength(socketPath, "utf8") > 100) {
    throw new Error(`POSIX worker socket path exceeds the 100 byte limit (${Buffer.byteLength(socketPath, "utf8")}): ${socketPath}`);
  }
  const child = spawn(nodeExecutable, [
    path.join(productRoot, "apps", "worker-agent", "scripts", "worker-host.mjs"),
    "--node", nodeExecutable,
    "--service", path.join(productRoot, "apps", "worker-agent", "dist", "agent-service.js"),
    "--worker-home", workerHome,
    "--socket", socketPath,
  ], {
    cwd: runRoot,
    env: { ...env, PATH: `${path.dirname(nodeExecutable)}${path.delimiter}${env.PATH ?? ""}` },
    stdio: ["ignore", "pipe", "pipe"],
    // A group leader lets a harness destroy the host and its children with one signal, which is what
    // taskkill /T /F does on Windows. Without it a forced kill can leave the agent service running.
    detached: true,
  });
  let output = "";
  const collect = (chunk) => {
    output = `${output}${chunk}`.slice(-100_000);
    // Harnesses that keep their own rolling buffer need the stream too, or a crash reports nothing.
    onOutput?.(chunk);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return { child, endpoint: socketPath, getOutput: () => output };
}

/**
 * Waits for the endpoint to accept a connection, and fails fast with the captured host output when the
 * child dies first. On 2026-11-26 a bare "connect ENOENT" hid an UnauthorizedAccessException for a whole
 * debugging cycle, so a harness that is meant to report honestly must not swallow that.
 */
export async function waitForWorkerEndpoint({
  endpoint,
  child,
  getOutput = () => "",
  timeoutMs = 30_000,
  label = "worker endpoint",
}) {
  const deadline = Date.now() + timeoutMs;
  let exited = null;
  child?.once?.("exit", (code, signal) => { exited = { code, signal }; });
  while (Date.now() < deadline) {
    if (await canConnect(endpoint)) return endpoint;
    if (exited) {
      throw new Error(`${label} exited before it was ready (code ${exited.code}, signal ${exited.signal}): ${getOutput().slice(-1_200)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} was not reachable within ${timeoutMs}ms: ${getOutput().slice(-1_200)}`);
}

function canConnect(endpoint) {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    const settle = (value) => { socket.removeAllListeners(); socket.destroy(); resolve(value); };
    socket.setTimeout(2_000, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
    socket.once("timeout", () => settle(false));
  });
}
