#!/usr/bin/env node
// Decide RE-VERIFICATION-POLICY.md by command instead of by judgement.
//
// The policy says a gate is re-run only when the code it exercises changed, and that a citation must ship the
// output of two git diff commands as its receipt. Until now no gate declared which paths it exercises, so the
// rule could not actually be run: every "this change is irrelevant to that row" was an unmeasured claim. This
// script makes the claim mechanical.
//
// Exit status: 1 if a PASS row is bound to a candidate whose subject paths have since changed, because that
// green cell is not a statement about the current tree. Staleness under FAIL or NOT_RUN is reported but does
// not fail the run - those rows make no current claim to defend.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const repo = path.resolve(import.meta.dirname, "..");
const bindings = JSON.parse(readFileSync(path.join(repo, "verification", "gate-bindings.json"), "utf8"));
const ledger = readFileSync(path.join(repo, "verification", "GATES.md"), "utf8").split(/\r?\n/);

function git(args) {
  return execFileSync("git", args, {
    cwd: repo, encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

const head = git(["rev-parse", "HEAD"]);
const rows = new Map();
for (const line of ledger) {
  if (!line.startsWith("| ")) continue;
  const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
  if (cells.length < 7 || !["PASS", "FAIL", "NOT_RUN"].includes(cells[2])) continue;
  if (!rows.has(cells[0])) rows.set(cells[0], line);
}

const results = [];
const problems = [];
for (const [gate, binding] of Object.entries(bindings.gates)) {
  const row = rows.get(gate);
  if (!row) {
    problems.push(`${gate}: listed in gate-bindings.json but has no graded row in GATES.md`);
    continue;
  }
  const status = row.split("|").slice(1, -1)[2].trim();
  if (!row.includes(binding.candidate)) {
    problems.push(`${gate}: bound candidate ${binding.candidate} does not appear in the ledger row, so the binding file disagrees with the ledger`);
    continue;
  }
  let full;
  try {
    full = git(["rev-parse", "--verify", `${binding.candidate}^{commit}`]);
  } catch {
    problems.push(`${gate}: bound candidate ${binding.candidate} does not resolve to a commit in this repository`);
    continue;
  }
  let ancestor = true;
  try {
    git(["merge-base", "--is-ancestor", full, head]);
  } catch {
    ancestor = false;
  }
  if (!ancestor) {
    problems.push(`${gate}: bound candidate ${full.slice(0, 12)} is not an ancestor of HEAD, so nothing about it is a statement about this tree`);
    continue;
  }
  const diff = git(["diff", "--name-only", `${full}..HEAD`, "--", ...binding.subjects]);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "--", ...binding.subjects]);
  const changed = diff ? diff.split("\n").filter(Boolean) : [];
  const stray = untracked ? untracked.split("\n").filter(Boolean) : [];
  const verdict = changed.length + stray.length === 0 ? "CITATION_STANDS" : "RE_RUN_REQUIRED";
  results.push({ gate, status, verdict, bound: full.slice(0, 12), changed, stray });
  if (verdict === "RE_RUN_REQUIRED" && status === "PASS") {
    problems.push(`${gate}: PASS but ${changed.length} subject-path file(s) changed since ${full.slice(0, 12)}${stray.length ? ` and ${stray.length} untracked` : ""}`);
  }
}

console.log(`gate-bindings: ${results.length} rows over candidate ${head.slice(0, 12)}`);
for (const result of results.sort((a, b) => a.gate.localeCompare(b.gate))) {
  const detail = result.changed.length ? ` [${result.changed.slice(0, 4).join(", ")}${result.changed.length > 4 ? ", ..." : ""}]` : "";
  console.log(`  ${result.gate.padEnd(12)} ${result.status.padEnd(7)} ${result.bound} ${result.verdict}${detail}`);
}
const stands = results.filter((r) => r.verdict === "CITATION_STANDS").length;
const required = results.filter((r) => r.verdict === "RE_RUN_REQUIRED").length;
console.log(`summary: ${stands} citations stand, ${required} need a re-run, ${problems.length} problems`);
if (problems.length) {
  for (const problem of problems) console.log(`PROBLEM: ${problem}`);
  console.log("GATE_BINDINGS=FAIL");
  process.exitCode = 1;
} else {
  console.log("GATE_BINDINGS=PASS");
}
