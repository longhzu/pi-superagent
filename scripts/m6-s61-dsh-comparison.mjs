#!/usr/bin/env node
// Gate S61: reproduce a synthetic load and compare scheduling behaviour with the DSH prototype.
//
// Our side runs for real and needs no model: the admission and queueing model is deterministic arithmetic.
// The comparison needs numbers from the other side. The plan pins that other side to
// deepseek-ai/dsh-superagent-prototype@8c32a9dc, and the pinned tree is searched for a declared synthetic-load
// scenario carrying scheduling figures. If it declares none, the gate is NOT_RUN and says so; a reference
// figure improvised here would be the exact thing S61 exists to prevent.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { externalToolReason, m6EvidenceDir } from "./m6-shared.mjs";

const donorRoot = process.env.PI_M6_DSH_ROOT ?? "";

const result = await runGate("S61",
  "A synthetic load is reproduced on both sides and compared on scheduling metrics only, labelled as simulated.",
  async ({ check, dependency, summarize }) => {
    const { SYNTHETIC_WORKLOAD, checkSyntheticInvariants, compareScheduling, findDshBaseline, simulateScheduling } =
      await importProduct("apps/server/dist/tooling/synthetic-load.js");

    const ours = simulateScheduling(SYNTHETIC_WORKLOAD);
    summarize({ ourMetrics: ours, workloadId: SYNTHETIC_WORKLOAD.id });
    check("our synthetic run declares itself simulated", ours.simulated === true);
    check("our synthetic run conserves tickets", checkSyntheticInvariants(ours).length === 0,
      JSON.stringify(checkSyntheticInvariants(ours)));
    check("priority-then-arrival admission order holds", ours.admissionOrderPreserved === true,
      `settled ${ours.settled}, still queued ${ours.stillQueued}, longest wait ${ours.longestStarvationTurns} turns`);
    check("the comparison refuses an unlabelled reference", compareScheduling(ours, { ...ours, simulated: false }).comparable === false);
    check("the comparison refuses a reference carrying task-outcome fields",
      compareScheduling(ours, { ...ours, successRate: 0.5 }).comparable === false,
      "S61 is a scheduling gate, so outcome fields are a refusal rather than a filter");
    check("the comparison reports only scheduling differences", (() => {
      const diff = compareScheduling(ours, { ...ours, starvationRuns: ours.starvationRuns + 3 });
      return diff.comparable === true && diff.diffs.length === 1 && diff.diffs[0].startsWith("starvationRuns:");
    })());

    const donorPresent = donorRoot !== "" && existsSync(donorRoot);
    dependency("the pinned donor tree deepseek-ai/dsh-superagent-prototype@8c32a9dc", donorPresent,
      externalToolReason("PI_M6_DSH_ROOT", donorRoot, donorPresent, "point it at the donor checkout (a path, never a credential)"));

    if (donorPresent) {
      const texts = new Map();
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== ".git") walk(full); continue; }
          if (!/\.(md|ts|js|json|py|yml|yaml|txt)$/.test(entry.name)) continue;
          if (statSync(full).isFile() && statSync(full).size < 400_000) texts.set(path.relative(donorRoot, full).split(path.sep).join("/"), readFileSync(full, "utf8"));
        }
      };
      walk(donorRoot);
      const found = findDshBaseline(texts);
      summarize({ donorFilesSearched: texts.size, donorObservations: found.observations });
      for (const observation of found.observations) check(`donor search: ${observation.slice(0, 70)}`, true, observation);
      dependency("a declared synthetic-load scenario with scheduling figures in the donor", found.baseline !== null,
        found.observations[found.observations.length - 1] ?? "no observations recorded");
      if (found.baseline !== null) {
        const comparison = compareScheduling(ours, found.baseline.metrics);
        check("the two sides are comparable on scheduling metrics only", comparison.comparable,
          JSON.stringify(comparison.issues));
        if (comparison.comparable) {
          check("scheduling metrics agree", comparison.diffs.length === 0, comparison.diffs.join(" | "));
        }
      }
    }
  },
  { evidenceDir: m6EvidenceDir(), filePrefix: "m6" },
);
console.log(printGate("S61", result));
process.exit(result.exitCode);
