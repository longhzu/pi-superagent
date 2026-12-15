#!/usr/bin/env node
// Gate S44 - one remote action executes only under its exact approved payload,
// target, Mandate hash and expiry; digest, hash, expiry and tamper negatives are
// all refused before anything reaches GitHub.
import process from "node:process";
import { runM3Gate } from "../apps/server/dist/source/acceptance/m3-acceptance-harness.js";
import { printResult, usage } from "./m3-gate-runner.mjs";

if (process.argv.includes("--help")) {
  console.log(usage("S44"));
  console.log("");
  console.log("PI_SUPERAGENT_M3_ISSUE_NUMBER            existing Issue the approved comment lands on");
  console.log("PI_SUPERAGENT_M3_ALLOW_EXTERNAL_WRITES   set to CONFIRM_GITHUB_WRITE for this run");
  process.exit(0);
}
const result = await runM3Gate("S44", process.argv.slice(2));
console.log(printResult("S44", result));
process.exitCode = result.exitCode;
