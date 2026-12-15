#!/usr/bin/env node
// Gates S58 and S59: the 24-hour soak and the 7-day canary.
//
// These are wall-clock gates. There is no honest way to compress them, and the most common way a soak gate
// gets bought is a runner that "simulates" the window. This script therefore refuses to produce a PASS at
// all: it plans the window, checks that the operator approved it by name, and records NOT_RUN with the
// samples that a real run must fill in. Running it repeatedly does not accumulate into a pass.
import process from "node:process";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { m6EvidenceDir } from "./m6-shared.mjs";

const approval = process.env.PI_M6_SOAK_APPROVED_BY ?? "";
const liveRun = process.env.PI_M6_SOAK_SAMPLES ?? "";

for (const [gate, profileId] of [["S58", "24h"], ["S59", "7d"]]) {
  const result = await runGate(gate,
    gate === "S58"
      ? "Twenty-four hours of continuous operation with no unexplained leak, orphan, stuck state or invalid evidence."
      : "Seven days of controlled canary with every external action traceable and every intervention recoverable.",
    async ({ check, dependency, summarize }) => {
      const { planSoak, evaluateSoak } = await importProduct("apps/server/dist/tooling/soak.js");

      const planned = planSoak({ profileId, startAt: new Date().toISOString(), operatorApproval: approval || null });
      if (!planned.ok) {
        check(`the ${profileId} window refuses to start unapproved or compressed`, planned.issues.length > 0, planned.issues.map((issue) => issue.code).join(","));
      } else {
        check(`the ${profileId} plan covers the whole window`, planned.checkpoints.length > 1, `${planned.checkpoints.length} checkpoints`);
      }
      // The refusal to compress is the property worth testing today: a short run must not be plannable as a soak.
      const compressed = planSoak({ profileId, startAt: new Date().toISOString(), minutes: 60, operatorApproval: approval || "operator" });
      check(`a ${profileId} profile cannot be compressed to one hour`, !compressed.ok && compressed.issues.some((issue) => issue.code === "COMPRESSION_REFUSED"));

      if (liveRun !== "") {
        const samples = JSON.parse(liveRun);
        const verdict = evaluateSoak(samples, profileId === "24h" ? 1440 : 10_080);
        check("the recorded window produced enough samples", verdict.sufficientSamples, `${samples.length} sample(s)`);
        check("no leak was observed", !verdict.leakSuspected, verdict.reasons.join("; "));
        check("no stall was observed", !verdict.stallSuspected, `longest ${verdict.longestStuckMinutes} minutes`);
        check("the evidence chain stayed valid", !verdict.evidenceBroken);
        summarize({ samples: samples.length, growthMbPerHour: verdict.growthMbPerHour });
      }
      summarize({ profileId, plannedCheckpoints: planned.ok ? planned.checkpoints.length : 0, approvedBy: approval || null });

      dependency(`operator approval to start the ${profileId} window`, approval !== "",
        approval === "" ? "PI_M6_SOAK_APPROVED_BY is unset; the soak is a named operator decision, not an agent one" : `approved by ${approval}`);
      dependency(`samples collected across the real ${profileId} window`, liveRun !== "",
        liveRun === "" ? `PI_M6_SOAK_SAMPLES is unset; nothing here can substitute for ${profileId} of elapsed time` : "samples supplied");
    },
    { evidenceDir: m6EvidenceDir(), filePrefix: "m6" },
  );
  console.log(printGate(gate, result));
  if (result.report.status === "FAIL") process.exitCode = 1;
}
