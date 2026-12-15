#!/usr/bin/env node
// CARD-PROGRESS-PHANTOM-DELIVERABLE.
//
// On 2026-11-29 the operator approved a checklist that this ledger said had been written into
// AUTONOMOUS-PROGRESS.md. It had not been written, in that revision or in any of the file's 14 revisions. The
// entry even referred to "the checklist above", which reads coherently, so nothing looked wrong until an
// approval landed on top of it.
//
// verify:cards proves that a referenced CARD id is registered. It says nothing about a sentence that claims a
// deliverable exists. This checker closes that gap with two mechanical rules:
//
//   1. Anaphora. If a line points "above" at a named thing (checklist, table, section, register, list), an
//      earlier line in the same file must actually contain that thing as a heading, table row or list item.
//   2. Completion claims. If a line says something was written, appended, added, sealed or created *into* a
//      file, that file must exist and must contain the thing claimed.
//
// Both rules are deliberately conservative and report the sentence they tripped on, so a false positive is
// cheap to see and expensive to ignore.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const repo = path.resolve(import.meta.dirname, "..");
// An explicit file argument lets the checker be demonstrated against a historical revision, which is how this
// rule earns its place: a check nobody has seen fail is a check nobody trusts.
const targets = process.argv.length > 2
  ? process.argv.slice(2).map((value) => path.resolve(value))
  : [
      path.join(repo, "verification", "reports", "AUTONOMOUS-PROGRESS.md"),
      path.join(repo, "verification", "GATES.md"),
    ];

// Restricted to nouns that denote a *structure* a file can contain. An earlier draft also flagged "the
// citation above" and "the numbers above", which point at prose and digits rather than at a section, and those
// produced four false alarms on the first run. A checker that cries wolf teaches readers to ignore it, which is
// the mistake CARD-REGISTER-COLUMN-DRIFT was withdrawn for.
// Nouns split by what counts as proof. A checklist, section, plan or register is delivered as a heading; a
// table, matrix, row or column legitimately lives in markup, so a table row may satisfy it. Without the split
// the rule flagged "the row for candidate 0823a2629610 stays above", which is a true sentence about a table row
// that no heading could satisfy.
const HEADING_NOUNS = ["checklist", "section", "register", "plan", "inventory", "walkthrough"];
const MARKUP_NOUNS = ["table", "matrix", "row", "column", "list", "entry"];
const STRUCTURAL_NOUNS = [...HEADING_NOUNS, ...MARKUP_NOUNS];
const ANAPHORA = new RegExp(`(?:the|that|this)\\s+(?:[a-z ]{0,20}?(?:${STRUCTURAL_NOUNS.join("|")}))\\b[^.\\n]{0,40}?\\b(?:above|earlier|preceding)\\b`, "gi");
const NOUN_STOPS = new Set(["the", "a", "an", "of", "in", "to", "and", "is", "was", "as", "it", "for", "above", "same", "named"]);

/** Words that make a heading or row count as "the thing" a reference points at. */
function keywords(phrase) {
  return phrase.toLowerCase().split(/[^a-z]+/).filter((word) => word.length > 3 && !NOUN_STOPS.has(word));
}

const problems = [];
let checked = 0;

for (const file of targets) {
  const relative = path.relative(repo, file) || path.basename(file);
  if (!existsSync(file)) { problems.push(`${relative}: listed as a checker target but missing`); continue; }
  const lines = readFileSync(file, "utf8").split(/\r?\n/);

  // Rule 1: anaphoric references must have a real antecedent earlier in the same file.
  lines.forEach((line, index) => {
    for (const match of line.matchAll(ANAPHORA)) {
      checked += 1;
      const phrase = match[0].replace(/\b(above|earlier|preceding)\b.*$/i, "").replace(/^(the|that|this)\s+/i, "").trim();
      const words = keywords(phrase);
      if (words.length === 0) continue;
      // "the table below" style forward references and headings that name themselves are fine; only an
      // antecedent that is nowhere in the structure above counts.
      // A heading is the unit that proves a thing was actually delivered. The first draft accepted any earlier
      // structural line, and that let it pass the very revision it was written to catch: the phantom case had a
      // queue-table row naming "checklist" as a to-do, so "the checklist above" looked satisfied by a promise
      // instead of by content. Mentions inside table cells and list items no longer count as an antecedent.
      const headingOnly = HEADING_NOUNS.some((noun) => phrase.toLowerCase().includes(noun));
      const earlier = lines.slice(0, index);
      const antecedent = earlier.findIndex((candidate) => {
        const trimmed = candidate.trim();
        const isHeading = /^#{2,6}\s/.test(trimmed);
        const isMarkup = headingOnly ? false : /^(\||[-*]\s)/.test(trimmed);
        if (!isHeading && !isMarkup) return false;
        const lower = candidate.toLowerCase();
        return words.some((word) => lower.includes(word));
      });
      if (antecedent < 0) {
        problems.push(`${relative}:${index + 1} points at "the ${phrase} above" but no earlier heading, table row or list item mentions it`);
      }
    }
  });

  // Rule 2: a claim that something was written into a file must be checkable against that file.
  const CLAIM = /\b(checklist|table|section|register|matrix|entry|row|note|probe|script|test)\b[^.]{0,120}\b(?:was|were|is|has been|have been)?\s*(?:written|appended|added|created|recorded|installed|sealed)\s+(?:in|into|to|under)\s+`?([A-Za-z0-9_./-]+\.(?:md|json|mjs|ts|ps1|txt))`?/gi;
  lines.forEach((line, index) => {
    for (const match of line.matchAll(CLAIM)) {
      checked += 1;
      const target = match[2];
      let candidates = [
        path.join(repo, target),
        path.join(repo, "verification", target),
        path.join(repo, "verification", "reports", target),
      ];
      // A claim may cite a bare file name; search the tree for it rather than declaring it missing, which is
      // how the first run falsely reported artifact-binding.test.ts did not exist.
      if (!candidates.some((candidate) => existsSync(candidate))) {
        const base = path.basename(target);
        const walk = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
          if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") return [];
          const absolute = path.join(directory, entry.name);
          return entry.isDirectory() ? walk(absolute) : (entry.name === base ? [absolute] : []);
        });
        candidates = walk(repo);
      }
      const found = candidates.find((candidate) => existsSync(candidate));
      if (!found) {
        problems.push(`${relative}:${index + 1} claims something was written into ${target}, which does not exist`);
        continue;
      }
      const word = match[1].toLowerCase();
      if (/\.(?:md|txt)$/.test(target) && !readFileSync(found, "utf8").toLowerCase().includes(word)) {
        problems.push(`${relative}:${index + 1} claims a ${word} was written into ${target}, but that file never mentions "${word}"`);
      }
    }
  });
}

console.log(`progress-claims: ${checked} claim(s) examined across ${targets.length} file(s)`);
if (problems.length > 0) {
  for (const problem of problems) console.log(`PROBLEM: ${problem}`);
  console.log(`PROGRESS_CLAIMS=FAIL (${problems.length} problems)`);
  process.exitCode = 1;
} else {
  console.log("every anaphoric reference has an antecedent and every written-into claim resolves to a file that contains it");
  console.log("PROGRESS_CLAIMS=PASS");
}
