#!/usr/bin/env node
// Gate S60: at least twenty real development tasks, with success rate, human interventions, tokens and
// P50/P95 published. Nothing about this gate can be produced on one machine without a dataset.
//
// The OpenHands benchmarks donor (60b3548c) that supplies the ACP and SWE-bench drivers is not present in
// .github-research - the sparse checkout is empty - so the ACP spike cannot be built from source here and
// this script does not pretend to have one. It validates the contract and stops, reporting NOT_RUN with the
// exact inputs a human has to supply.
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { m6EvidenceDir } from "./m6-shared.mjs";

const taskSetPath = process.env.PI_M6_TASK_SET ?? "";

const result = await runGate("S60",
  "Twenty or more real tasks run end to end, with a complete observation for every one of them.",
  async ({ check, dependency, summarize }) => {
    const { buildTaskPlan, parseTaskFile, percentile, summarizeRuns } = await importProduct("apps/server/dist/tooling/eval-runner.js");

    // Contract checks against the built product. These certify the runner's arithmetic and its refusals;
    // they say nothing about whether the system can complete a task, which is what S60 is about.
    const sample = JSON.stringify({
      instance_id: "sample-1", repo: "acme/widget", base_commit: "abc1234",
      problem_statement: "Round-trip a padded record", FAIL_TO_PASS: ["tests/test_widget.py::test_pad"], category: "bug",
    });
    const parsed = parseTaskFile(sample);
    check("a documented instance record parses", parsed.tasks.length === 1 && parsed.issues.length === 0, JSON.stringify(parsed.issues));
    check("a task file carrying a credential key is refused", parseTaskFile(`{"instance_id":"x","repo":"a/b","base_commit":"abc1234","problem_statement":"p","FAIL_TO_PASS":["t::u"],"access_token":"z"}`).tasks.length === 0);
    const small = buildTaskPlan(parsed.tasks, { minimumTasks: 20 });
    check("a one-task population cannot be planned as S60", small.plan.length === 0 && small.issues.some((issue) => issue.code === "BELOW_MINIMUM_TASKS"));
    const partial = summarizeRuns(["a#1", "b#1"], [{ taskId: "a", runNumber: 1, outcome: "scored", success: true }]);
    check("an unfinished run is blocked rather than dropped", partial.blockedRuns === 1 && partial.gateEligible === false, partial.reason);
    check("percentiles stay null instead of becoming zero", percentile([], 0.95) === null);

    dependency("a SWE-bench task set of at least 20 instances at SWE-bench/SWE-bench@02e7a74f",
      taskSetPath !== "" && existsSync(taskSetPath),
      taskSetPath === "" ? "PI_M6_TASK_SET is unset; point it at a JSONL task file (path only, never a credential)" : `configured at ${taskSetPath} but not found`);
    dependency("an ACP adapter for Pi SuperAgent", false,
      "the benchmarks donor 60b3548c is absent from .github-research, so the ACP command mapping cannot be written from source; supply the donor checkout or author the adapter against a reviewed spec");
    dependency("a model broker reachable for twenty real task runs", false, "not attempted here: S60 spends real tokens and needs the operator's go-ahead");

    if (taskSetPath !== "" && existsSync(taskSetPath)) {
      const { tasks, issues } = parseTaskFile(readFileSync(taskSetPath, "utf8"));
      summarize({ tasksParsed: tasks.length, parseIssues: issues.length });
      check("every line of the supplied task set parsed", issues.length === 0, `${issues.length} issue(s)`);
      check("the supplied set reaches the claimed population", tasks.length >= 20, `${tasks.length} task(s)`);
    }
  },
  { evidenceDir: m6EvidenceDir(), filePrefix: "m6" },
);
console.log(printGate("S60", result));
process.exit(result.exitCode);
