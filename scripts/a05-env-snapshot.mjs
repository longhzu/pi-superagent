import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function commandOutput(executable, args) {
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true });
  return {
    exitCode: result.status,
    stdout: result.stdout?.trim() ?? "",
    stderr: result.stderr?.trim() ?? "",
  };
}

export function writeEnvironmentSnapshot(layer, destination) {
  const environment = {};
  for (const name of Object.keys(process.env).sort()) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  const snapshot = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    layer,
    pid: process.pid,
    parentPid: process.ppid,
    identity: {
      user: commandOutput("whoami.exe", ["/user", "/fo", "csv"]),
      groups: commandOutput("whoami.exe", ["/groups", "/fo", "csv"]),
    },
    environment,
  };
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return {
    path: destination,
    sha256: createHash("sha256").update(readFileSync(destination)).digest("hex"),
    keys: Object.keys(environment).sort(),
  };
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const layer = process.argv[2];
  const destination = process.argv[3];
  if (!layer || !destination) throw new Error("Usage: a05-env-snapshot.mjs <layer> <destination>");
  writeEnvironmentSnapshot(layer, destination);
}
