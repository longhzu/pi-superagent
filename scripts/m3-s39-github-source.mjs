#!/usr/bin/env node
// Gate S39 - read-only ingestion of live GitHub Issue, Pull Request, review and
// check-run streams, with conditional cursors and replay safety.
// Run `npm run build` first. Without the dedicated test repository and a
// repository-scoped GitHub App this reports NOT_RUN, never a simulated PASS.
import process from "node:process";
import { runM3Gate } from "../apps/server/dist/source/acceptance/m3-acceptance-harness.js";
import { printResult, usage } from "./m3-gate-runner.mjs";

if (process.argv.includes("--help")) {
  console.log(usage("S39"));
  process.exit(0);
}
const result = await runM3Gate("S39", process.argv.slice(2));
console.log(printResult("S39", result));
process.exitCode = result.exitCode;
