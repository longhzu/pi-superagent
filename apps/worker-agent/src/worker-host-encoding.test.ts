import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// Real PowerShell host + named pipe round-trip with CJK payloads. The host
// must forward UTF-8 bytes unchanged regardless of the console code page
// (GBK/936 on zh-CN Windows), otherwise model output such as review reasons
// arrives mojibake'd (e.g. "交付" -> "搴斾氦").

const hostScript = fileURLToPath(new URL("../scripts/worker-host.ps1", import.meta.url));
const verificationScript = fileURLToPath(new URL("../scripts/verification-job.ps1", import.meta.url));
const powerShellExecutable = path.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
);

function connectWithRetry(pipeName: string, host: ChildProcess, stderr: () => string): Promise<net.Socket> {
  const deadline = Date.now() + 20_000;
  const attempt = async (): Promise<net.Socket> => {
    if (host.exitCode !== null) throw new Error(`Worker host exited early: ${stderr().slice(-1500)}`);
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(`\\\\.\\pipe\\${pipeName}`);
        socket.once("connect", () => resolve(socket));
        socket.once("error", reject);
      });
    } catch (error) {
      if (Date.now() >= deadline) throw new Error(`Pipe never became available: ${stderr().slice(-1500)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
      return attempt();
    }
  };
  return attempt();
}

function readFrame(socket: net.Socket): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error("Timed out waiting for pipe response frame.")), 15_000);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length >= 4 + length) {
          clearTimeout(timer);
          socket.off("data", onData);
          resolve(buffer.subarray(4, 4 + length));
        }
      }
    };
    socket.on("data", onData);
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.once("close", () => { clearTimeout(timer); reject(new Error("Pipe closed before a full response frame arrived.")); });
  });
}

async function roundTrip(pipeName: string, request: unknown, host: ChildProcess, stderr: () => string): Promise<{ echo: string }> {
  const socket = await connectWithRetry(pipeName, host, stderr);
  try {
    const payload = Buffer.from(JSON.stringify(request), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);
    socket.write(Buffer.concat([header, payload]));
    const response = await readFrame(socket);
    return JSON.parse(response.toString("utf8")) as { echo: string };
  } finally {
    socket.destroy();
  }
}

describe.skipIf(process.platform !== "win32")("worker-host.ps1 UTF-8 transport", () => {
  it("round-trips CJK payloads through the real PowerShell host without code page corruption", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "pi-hostenc-"));
    const pipeName = `pi-hostenc-${process.pid}-${Date.now()}`;
    const servicePath = path.join(home, "stub-service.mjs");
    writeFileSync(servicePath, [
      "import { createInterface } from 'node:readline';",
      "const rl = createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  const request = JSON.parse(line);",
      "  process.stdout.write(JSON.stringify({ echo: request.payload }) + '\\n');",
      "});",
      "",
    ].join("\n"), "utf8");
    const host = spawn(powerShellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", hostScript,
      "-NodePath", process.execPath,
      "-ServicePath", servicePath,
      "-WorkerHome", home,
      "-PipeName", pipeName,
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let hostStderr = "";
    host.stderr.on("data", (chunk: Buffer) => { hostStderr += chunk.toString("utf8"); });
    let failure: unknown = null;
    try {
      const first = await roundTrip(pipeName, { payload: "交付验收：中文编码回归" }, host, () => hostStderr);
      assert.equal(first.echo, "交付验收：中文编码回归");
      const second = await roundTrip(pipeName, { payload: "mixed ASCII + 汉字第二次往返" }, host, () => hostStderr);
      assert.equal(second.echo, "mixed ASCII + 汉字第二次往返");
    } catch (error) {
      failure = error;
    } finally {
      if (host.pid) spawnSync("taskkill", ["/PID", String(host.pid), "/T", "/F"], { encoding: "utf8" });
      if (host.exitCode === null) {
        await Promise.race([
          new Promise((resolve) => host.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 5000)),
        ]);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    if (failure) throw failure;
  }, 90_000);
});

describe.skipIf(process.platform !== "win32")("verification-job.ps1 UTF-8 result transport", () => {
  it("returns CJK verification output from the result record without code page corruption", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "pi-verifyenc-"));
    const runnerPath = path.join(home, "stub-runner.mjs");
    const responsePath = path.join(home, "result.json");
    const requestPath = path.join(home, "request.json");
    const expectedOutput = "验证输出：中文测试日志\ntests 1\npass 1\nfail 0";
    writeFileSync(runnerPath, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const request = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      `writeFileSync(request.responsePath, JSON.stringify({ exitCode: 0, output: ${JSON.stringify(expectedOutput)}, endedAt: new Date().toISOString() }), 'utf8');`,
      "",
    ].join("\n"), "utf8");
    writeFileSync(requestPath, JSON.stringify({
      executable: process.execPath, args: [], cwd: home, env: {},
      responsePath, startedAt: new Date().toISOString(), timeoutMs: 30_000,
    }), "utf8");
    const host = spawn(powerShellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", verificationScript,
      "-NodePath", process.execPath,
      "-RunnerPath", runnerPath,
      "-RequestPath", requestPath,
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = Buffer.alloc(0);
    let stderr = "";
    host.stdout.on("data", (chunk: Buffer) => { stdout = Buffer.concat([stdout, chunk]); });
    host.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    let failure: unknown = null;
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Verification host timed out: ${stderr.slice(-1500)}`)), 60_000);
        host.once("exit", (code) => { clearTimeout(timer); resolve(code); });
        host.once("error", (error) => { clearTimeout(timer); reject(error); });
      });
      assert.equal(exitCode, 0, `verification host failed: ${stderr.slice(-1500)}`);
      const result = JSON.parse(stdout.toString("utf8")) as { exitCode: number; output: string; timedOut: boolean };
      assert.equal(result.exitCode, 0);
      assert.equal(result.timedOut, false);
      assert.equal(result.output, expectedOutput);
    } catch (error) {
      failure = error;
    } finally {
      if (host.exitCode === null && host.pid) spawnSync("taskkill", ["/PID", String(host.pid), "/T", "/F"], { encoding: "utf8" });
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    if (failure) throw failure;
  }, 90_000);
});
describe.skipIf(process.platform === "win32")("POSIX verification host UTF-8 transport", () => {
  it("round-trips CJK output through the real POSIX job host without code page corruption", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "pi-posix-hostenc-"));
    const verificationScript = fileURLToPath(new URL("../scripts/verification-job.mjs", import.meta.url));
    const runnerPath = path.join(home, "runner.mjs");
    const requestPath = path.join(home, "request.json");
    const responsePath = path.join(home, "result.json");
    const expectedOutput = "POSIX 验证输出：中文测试日志\n测试 1\n通过 1\n失败 0";
    writeFileSync(runnerPath, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const request = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      `writeFileSync(request.responsePath, JSON.stringify({ exitCode: 0, output: ${JSON.stringify(expectedOutput)}, endedAt: new Date().toISOString() }), 'utf8');`,
    ].join("\n"), "utf8");
    writeFileSync(requestPath, JSON.stringify({ responsePath, timeoutMs: 30_000 }));
    const host = spawn(process.execPath, [
      verificationScript, "--node", process.execPath, "--runner", runnerPath, "--request", requestPath,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = Buffer.alloc(0);
    let stderr = "";
    host.stdout.on("data", (chunk) => { stdout = Buffer.concat([stdout, Buffer.from(chunk)]); });
    host.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`POSIX verification host timed out: ${stderr.slice(-1500)}`)), 60_000);
        host.once("exit", (code) => { clearTimeout(timer); resolve(code); });
        host.once("error", (error) => { clearTimeout(timer); reject(error); });
      });
      assert.equal(exitCode, 0, `POSIX verification host failed: ${stderr.slice(-1500)}`);
      const result = JSON.parse(stdout.toString("utf8")) as { exitCode: number; output: string; timedOut: boolean };
      assert.equal(result.exitCode, 0);
      assert.equal(result.timedOut, false);
      assert.equal(result.output, expectedOutput);
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 90_000);
});
