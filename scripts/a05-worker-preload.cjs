"use strict";

const { mkdirSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const workerHome = process.env.PI_SUPERAGENT_WORKER_HOME;
if (workerHome) {
  const destination = path.join(workerHome, "acceptance", "a05", "worker-agent-environment.json");
  const identity = (name, args) => {
    const result = spawnSync(name, args, { encoding: "utf8", windowsHide: true });
    return { exitCode: result.status, stdout: result.stdout?.trim() ?? "", stderr: result.stderr?.trim() ?? "" };
  };
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, `${JSON.stringify({
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    layer: "worker-agent",
    pid: process.pid,
    parentPid: process.ppid,
    identity: {
      user: identity("whoami.exe", ["/user", "/fo", "csv"]),
      groups: identity("whoami.exe", ["/groups", "/fo", "csv"]),
    },
    environment: Object.fromEntries(Object.entries(process.env).filter((entry) => entry[1] !== undefined)),
    executable: process.execPath,
    entrypoint: process.argv[1] ?? null,
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}
