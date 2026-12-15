import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// Why this test exists: the A27 restart probe seeds four stage states through the real Store before it
// restarts an isolated ControlPlane. The `wait` stage writes a PendingAction, and the store refuses one
// that omits `agentNodeId` or `workerSlot`. On the acceptance target that refusal fired during seeding,
// so the probe exited 1 and BASE-OS's A27 row graded FAIL without ever exercising the human-wait leg.
// Both product callers already pass the fields, which is why no unit test caught it: the broken caller
// was the harness. This test runs the probe's own seeding, so a payload that drifts from the store
// contract fails here rather than on a target an hour later.
// apps/server/src/source/acceptance/<file> -> up six levels is the repository root.
const repoRoot = path.resolve(fileURLToPath(import.meta.url),
  "..", "..", "..", "..", "..", "..");
const probeScript = path.join(repoRoot, "scripts", "a27-restart-probe.mjs");
const distStore = path.join(repoRoot, "apps", "server", "dist", "store", "store.js");
const STAGES = ["model", "tool", "wait", "verification"];

function runProbe(environment: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), "a27-seed-contract-"));
  const resultPath = path.join(dir, "a27-seed-result.json");
  const run = spawnSync(process.execPath, [probeScript], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      PI_SUPERAGENT_ROOT: repoRoot,
      PI_SUPERAGENT_A27_RESULT: resultPath,
      ...environment,
    },
  });
  const artifact = existsSync(resultPath)
    ? JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, unknown>
    : null;
  return { run, artifact };
}

describe("A27 restart probe seeding", () => {
  it("seeds every stage through the real store, including the wait-stage PendingAction", () => {
    assert.ok(existsSync(distStore),
      `The probe drives the built store at ${distStore}; run npm run build before npm run test.`);
    const { run, artifact } = runProbe({
      PI_SUPERAGENT_RESTART_PROBE_LEVEL: "fixture",
      PI_SUPERAGENT_A27_SEED_ONLY: "1",
    });
    assert.equal(run.status, 0,
      `seed-only pass exited ${run.status}: ${String(run.stdout).slice(-600)} ${String(run.stderr).slice(-600)}`);
    assert.ok(artifact, "the probe wrote no result artifact");
    assert.equal(artifact.status, "PASS", JSON.stringify(artifact));
    assert.equal(artifact.seedOnly, true);
    // simulated must stay true off a graded run: this pass restarts nothing, so it can never be
    // mistaken for production A27 evidence by the suite's own `simulated -eq $false` requirement.
    assert.equal(artifact.simulated, true);
    const stages = artifact.stages as Array<{ stage: string; seeded: { assignmentId: string } }>;
    assert.deepEqual(stages.map((stage) => stage.stage), STAGES);
    assert.ok(stages.every((stage) => typeof stage.seeded?.assignmentId === "string"));
  });

  it("refuses to dress a seed-only pass up as production evidence", () => {
    const { run, artifact } = runProbe({
      PI_SUPERAGENT_RESTART_PROBE_LEVEL: "production",
      PI_SUPERAGENT_A27_SEED_ONLY: "1",
    });
    assert.equal(run.status, 2, `expected NOT_RUN exit 2, got ${run.status}`);
    assert.ok(artifact);
    assert.equal(artifact.status, "NOT_RUN");
    assert.match(String(artifact.reason), /can never be production A27 evidence/);
  });
});
