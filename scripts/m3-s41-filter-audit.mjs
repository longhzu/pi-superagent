#!/usr/bin/env node
// Gate S41 - two-level filtering: the deterministic program filter plus the
// production Router-model semantic filter, with external Thread subscription,
// audited per live event. A deterministic evaluator can never satisfy this gate.
import process from "node:process";
import { runM3Gate } from "../apps/server/dist/source/acceptance/m3-acceptance-harness.js";
import { printResult, usage } from "./m3-gate-runner.mjs";

if (process.argv.includes("--help")) {
  console.log(usage("S41"));
  process.exit(0);
}
const result = await runM3Gate("S41", process.argv.slice(2));
console.log(printResult("S41", result));
process.exitCode = result.exitCode;
