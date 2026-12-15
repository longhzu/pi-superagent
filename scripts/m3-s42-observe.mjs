#!/usr/bin/env node
// Gate S42 - the observe boundary, refusal of auto without a persistent release
// approval, and exactly-once re-evaluation of observed events after auto release.
import process from "node:process";
import { runM3Gate } from "../apps/server/dist/source/acceptance/m3-acceptance-harness.js";
import { printResult, usage } from "./m3-gate-runner.mjs";

if (process.argv.includes("--help")) {
  console.log(usage("S42"));
  process.exit(0);
}
const result = await runM3Gate("S42", process.argv.slice(2));
console.log(printResult("S42", result));
process.exitCode = result.exitCode;
