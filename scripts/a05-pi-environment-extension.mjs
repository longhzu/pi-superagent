import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import boundaryGate from "../apps/worker-agent/dist/boundary-gate.js";
import { writeEnvironmentSnapshot } from "./a05-env-snapshot.mjs";

const snapshotScript = fileURLToPath(new URL("./a05-env-snapshot.mjs", import.meta.url));

export default function acceptanceEnvironmentProbe(pi) {
  boundaryGate(pi);
  const auditDirectory = process.env.PI_SUPERAGENT_AUDIT_DIR;
  if (!auditDirectory) return;

  writeEnvironmentSnapshot("pi", path.join(auditDirectory, "pi-environment.json"));
  const grandchild = path.join(auditDirectory, "grandchild-environment.json");
  const result = spawnSync(process.execPath, [snapshotScript, "grandchild", grandchild], {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`A05 grandchild environment snapshot failed: ${result.stderr || result.stdout}`);
  }
}
