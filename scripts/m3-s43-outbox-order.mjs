#!/usr/bin/env node
// Gate S43 - ordered Outbox delivery with a read-back GitHub receipt per action,
// settled-replay protection, and cancellation that can never execute.
// Two phases: this script prepares and hashes the actions, a human approves them
// through the Panel/API, and a resume run executes exactly what was approved.
import process from "node:process";
import { runM3Gate } from "../apps/server/dist/source/acceptance/m3-acceptance-harness.js";
import { printResult, usage } from "./m3-gate-runner.mjs";

if (process.argv.includes("--help")) {
  console.log(usage("S43"));
  process.exit(0);
}
const result = await runM3Gate("S43", process.argv.slice(2));
console.log(printResult("S43", result));
process.exitCode = result.exitCode;
