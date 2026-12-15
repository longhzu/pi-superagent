import { spawn } from "node:child_process";
import { mkdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const nodeExecutable = argument("node");
const servicePath = argument("service");
const workerHome = argument("worker-home");
const socketPath = argument("socket");
if (!nodeExecutable || !servicePath || !workerHome || !socketPath || !path.isAbsolute(socketPath)) {
  process.stderr.write(
    "usage: worker-host.mjs --node <path> --service <path> --worker-home <path> --socket <absolute-path>\n",
  );
  process.exitCode = 2;
} else {
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  let server;
  const service = spawn(nodeExecutable, [servicePath], {
    cwd: workerHome,
    env: { ...process.env, PI_SUPERAGENT_WORKER_HOME: workerHome },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let serviceBuffer = Buffer.alloc(0);
  let serviceWaiters = [];
  const consumeService = () => {
    while (true) {
      const index = serviceBuffer.indexOf(0x0a);
      if (index < 0) return;
      const line = serviceBuffer.subarray(0, index).toString("utf8").replace(/\r$/, "");
      serviceBuffer = serviceBuffer.subarray(index + 1);
      serviceWaiters.shift()?.resolve(line);
    }
  };
  const rejectService = (error) => {
    const waiters = serviceWaiters;
    serviceWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  };
  service.stdout.on("data", (chunk) => {
    serviceBuffer = Buffer.concat([serviceBuffer, Buffer.from(chunk)]);
    consumeService();
  });
  service.stderr.resume();
  service.on("error", rejectService);
  service.on("close", (code) => {
    rejectService(new Error(`Worker service exited with code ${code}.`));
    server?.close();
    process.exitCode = 1;
  });

  function requestService(line) {
    if (service.exitCode !== null || service.signalCode !== null) {
      return Promise.reject(new Error("Worker service is not running."));
    }
    const response = new Promise((resolve, reject) => serviceWaiters.push({ resolve, reject }));
    service.stdin.write(`${line}\n`);
    return response;
  }

  function readFrame(socket) {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
        if (buffer.length > 2 * 1024 * 1024) {
          socket.destroy();
          reject(new Error("Worker request is too large."));
          return;
        }
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (length < 1 || length > 2 * 1024 * 1024) {
          socket.destroy();
          reject(new Error("Invalid Worker request frame."));
          return;
        }
        if (buffer.length < length + 4) return;
        socket.off("data", onData);
        resolve(buffer.subarray(4, 4 + length).toString("utf8"));
      };
      socket.on("data", onData);
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Worker client disconnected.")));
    });
  }

  function writeFrame(socket, payload) {
    const bytes = Buffer.from(payload, "utf8");
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(bytes.length);
    socket.write(Buffer.concat([header, bytes]));
  }

  let queue = Promise.resolve();
  server = net.createServer((socket) => {
    socket.setNoDelay(true);
    queue = queue.then(async () => {
      let forwarded = false;
      try {
        const request = await readFrame(socket);
        if (process.env.PI_SUPERAGENT_WORKER_HOST_DEBUG) {
          process.stderr.write(`worker-host-request:${request}\n`);
        }
        forwarded = true;
        const response = await requestService(request);
        forwarded = false;
        writeFrame(socket, response);
      } catch {
        if (forwarded) {
          const waiting = new Promise((resolve) => {
            const previous = serviceWaiters.length;
            const check = () => {
              if (serviceWaiters.length < previous) return resolve();
              setTimeout(check, 50).unref();
            };
            check();
          });
          await Promise.race([waiting, new Promise((resolve) => setTimeout(resolve, 10000))]);
        }
      } finally {
        socket.destroy();
      }
    });
  });
  server.listen(socketPath, () => {
    process.stdout.write(`worker-host-ready:${socketPath}\n`);
  });

  const stop = () => {
    server.close();
    try {
      unlinkSync(socketPath);
    } catch {
      // A killed process may already have removed its endpoint.
    }
    service.kill("SIGTERM");
    setTimeout(() => service.kill("SIGKILL"), 5000).unref();
    process.exitCode = 0;
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
