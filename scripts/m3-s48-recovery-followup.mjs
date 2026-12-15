#!/usr/bin/env node
// Gate S48 - Source recovery after rate limit, server error and transport loss
// (cursors never advance, no duplicate ingest), lost-response reconciliation that
// never re-sends an applied write, and Pull Request follow-up ownership created by
// the production Source routing path back to the original Thread.
// The lost-response claim needs a transport able to apply a write and then drop the
// response: the fixture supplies it, a real run needs PI_SUPERAGENT_M3_RESPONSE_LOSS_PROXY.
import process from "node:process";
import { runM3Gate } from "../apps/server/dist/source/acceptance/m3-acceptance-harness.js";
import { printResult, usage } from "./m3-gate-runner.mjs";

if (process.argv.includes("--help")) {
  console.log(usage("S48"));
  console.log("");
  console.log("PI_SUPERAGENT_M3_ISSUE_NUMBER            existing Issue used for the lost-response action");
  console.log("PI_SUPERAGENT_M3_ALLOW_EXTERNAL_WRITES   set to CONFIRM_GITHUB_WRITE for this run");
  process.exit(0);
}
const result = await runM3Gate("S48", process.argv.slice(2));
console.log(printResult("S48", result));
process.exitCode = result.exitCode;
