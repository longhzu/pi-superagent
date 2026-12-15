#!/usr/bin/env node
// Gate S57: multi-worker load, with no loss, no deadlock and no overreach.
//
// k6 is an external AGPL binary (pinned donor grafana/k6@6d021433) and is deliberately not a dependency of
// this repository. Without the binary the gate is NOT_RUN: the in-repo invariant checker proves the checker
// works, not that the system held up under load, and confusing those two is how a load gate gets quietly
// bought with a unit test.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { externalToolReason, m6EvidenceDir } from "./m6-shared.mjs";

const k6Binary = process.env.PI_M6_K6_BIN ?? "";
const planeUrl = process.env.PI_M6_PLANE_URL ?? "";

/**
 * Refuses to spawn a path that is not recognisably an executable. A mis-set variable pointing at a data file
 * must not become "run whatever the shell association chooses"; the driver declines and leaves the gate NOT_RUN.
 */
function looksLikeExecutable(candidate) {
  if (candidate === "") return false;
  const lower = candidate.toLowerCase();
  return process.platform === "win32"
    ? /\.(exe|cmd|bat)$/.test(lower)
    : !lower.endsWith(".json") && !lower.endsWith(".md") && !lower.endsWith(".ts") && !lower.endsWith(".mjs");
}

const result = await runGate("S57",
  "Four workers under twenty queued Tickets and forty decisions per minute lose nothing, deadlock nowhere and overreach never.",
  async ({ check, dependency, summarize }) => {
    const { evaluateLoadRun, M6_LOAD_PROFILE, renderK6Environment } = await importProduct("apps/server/dist/tooling/load-plan.js");

    // The invariant set is exercised with a synthetic metrics object so a reviewer can see the checker
    // rejects a lost ticket. This is a property of the checker, not of the run, and is labelled as such.
    const clean = {
      acceptedTickets: 20, settledTickets: 18, inflightTickets: 2, rejectedTickets: 0,
      decisionsGenerated: 40, decisionsDelivered: 40, maxObservedConcurrency: 4, externalWrites: 0,
      longestStallSeconds: 9, p50Seconds: 6, p95Seconds: 12, deadlocksDetected: 0,
    };
    check("the checker accepts a fully accounted run", evaluateLoadRun(clean).every((entry) => entry.passed), "checker property, not a load result");
    const lost = evaluateLoadRun({ ...clean, settledTickets: 17 });
    check("the checker rejects a run that lost a ticket", lost.some((entry) => entry.name === "no ticket was lost" && !entry.passed), "checker property, not a load result");
    const over = evaluateLoadRun({ ...clean, maxObservedConcurrency: 6 });
    check("the checker rejects concurrency above the cap", over.some((entry) => !entry.passed), "checker property, not a load result");
    const unmeasured = evaluateLoadRun({ acceptedTickets: 20 });
    check("the checker fails closed on unmeasured invariants", unmeasured.some((entry) => !entry.passed && entry.name.includes("was measured")), "no silent pass");
    summarize({ profile: M6_LOAD_PROFILE, k6Environment: renderK6Environment() });

    const k6Present = k6Binary !== "" && existsSync(k6Binary);
    dependency("k6 binary (external, AGPL-3.0, not a project dependency)", k6Present && looksLikeExecutable(k6Binary),
      !k6Present
        ? externalToolReason("PI_M6_K6_BIN", k6Binary, false, "supply the path to a k6 6d021433-or-later binary to run the scenario")
        : looksLikeExecutable(k6Binary)
          ? `present at ${k6Binary}`
          : `PI_M6_K6_BIN points at ${k6Binary}, which exists but is not an executable; refusing to spawn it`);
    dependency("a running ControlPlane to load", planeUrl !== "", "PI_M6_PLANE_URL is unset; S57 needs an isolated plane instance on loopback, never the deployed one");

    if (k6Present && looksLikeExecutable(k6Binary) && planeUrl !== "") {
      const script = path.resolve("loadtests/pi-plane-load.js");
      const run = spawnSync(k6Binary, ["run", "--out", "json=-", script], {
        env: { ...process.env, ...renderK6Environment(), PI_M6_PLANE_URL: planeUrl },
        encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      });
      check("k6 exited cleanly", run.status === 0, `exit ${run.status}: ${String(run.stderr).slice(0, 400)}`);
      summarize({ k6ExitCode: run.status, k6StdoutTail: String(run.stdout).slice(-2000) });
    }
  },
  { evidenceDir: m6EvidenceDir(), filePrefix: "m6" },
);
console.log(printGate("S57", result));
process.exit(result.exitCode);
