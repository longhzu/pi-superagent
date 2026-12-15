#!/usr/bin/env node
// Builds the S64 evidence index: does every row in GATES.md resolve to bytes that exist and hash as claimed.
//
// This generates a record, not a grade. It never changes a status and never lifts a gate; it answers the
// narrower question that makes the other numbers usable. Exit code 1 means a row graded PASS cites something
// that cannot be verified, which is a defect in the record rather than a style complaint.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const built = path.join(root, "apps/server/dist/tooling/evidence-index.js");
if (!existsSync(built)) {
  console.error("Built product is missing. Run npm run build first.");
  process.exit(1);
}
const { buildIndex, parseGateRows, renderIndexMarkdown } = await import(pathToFileURL(built).href);

// Citations in GATES.md are written relative to verification/ with forward slashes, and they point at
// reports/*.md as well as evidence artifacts. Walking only evidence/ and letting path.join emit
// backslashes made every runs/<runId>/ citation look missing on Windows.
const verificationRoot = path.join(root, "verification");
const walk = (directory, prefix = "") => {
  const out = [];
  for (const entry of readdirSync(directory)) {
    const absolute = path.join(directory, entry);
    const relative = prefix === "" ? entry : `${prefix}/${entry}`;
    if (statSync(absolute).isDirectory()) out.push(...walk(absolute, relative));
    else out.push({ absolute, relative });
  }
  return out;
};
const gatesPath = path.join(root, "verification/GATES.md");
if (!existsSync(gatesPath)) {
  console.error("GATES.md not found, so there is nothing to index.");
  process.exit(1);
}
const gatesText = readFileSync(gatesPath, "utf8");
const files = existsSync(verificationRoot)
  ? walk(verificationRoot)
      .filter(({ relative }) => !relative.endsWith("GATES.md") && !relative.endsWith(".sha256"))
      .map(({ absolute, relative }) => {
        const sidecar = `${absolute}.sha256`;
        return {
          relativePath: relative,
          sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex"),
          bytes: statSync(absolute).size,
          ...(existsSync(sidecar)
            ? { sidecarClaim: readFileSync(sidecar, "utf8").trim().split(/\s+/)[0]?.toLowerCase() }
            : {}),
        };
      })
  : [];

const index = buildIndex(parseGateRows(gatesText), files);
const stamp = process.env.PI_M6_INDEX_STAMP ?? new Date().toISOString().slice(0, 10).replaceAll("-", "");
const reportsDir = path.join(root, "verification/reports");
let target = path.join(reportsDir, `EVIDENCE-INDEX-${stamp}.md`);
for (let revision = 2; existsSync(target) && revision < 1000; revision += 1) {
  target = path.join(reportsDir, `EVIDENCE-INDEX-${stamp}-r${revision}.md`);
}
mkdirSync(path.dirname(target), { recursive: true });
const markdown = renderIndexMarkdown(index, new Date().toISOString());
writeFileSync(target, markdown, "utf8");
writeFileSync(`${target.replace(/\.md$/, "")}.json`, `${JSON.stringify(index, null, 2)}\n`, "utf8");

// A row graded PASS whose artifact is absent or whose digest moved is the failure mode this whole project
// keeps hitting, so it is fatal here. Vocabulary problems in run-record rows are reported, not fatal,
// because CARD-GATES-VOCAB already tracks them as an open card for the operator to decide on.
const fatalKinds = new Set(["MISSING_FILE", "DIGEST_MISMATCH", "NO_EVIDENCE"]);
const fatal = index.rows.filter((row) => row.status === "PASS" && row.findings.some((finding) => fatalKinds.has(finding.kind)));
console.log(`EVIDENCE INDEX: rows ${index.totals.rows}, resolvable ${index.totals.resolvable}, broken ${index.totals.broken}, files ${index.files.length}, uncited ${index.uncitedFiles.length}`);
for (const row of index.rows.filter((entry) => entry.findings.length > 0)) {
  for (const finding of row.findings) console.log(`  ${row.rowId} [${row.status}] ${finding.kind}: ${finding.detail}`);
}
console.log(`written: ${path.relative(root, target)}`);
const digest = createHash("sha256").update(markdown).digest("hex");
writeFileSync(`${target}.sha256`, `${digest}\n`, "utf8");
console.log(`sha256:  ${digest}`);
if (fatal.length > 0) {
  console.log(`INDEX_EXIT=1 (${fatal.length} PASS row(s) cite unverifiable evidence)`);
  process.exit(1);
}
console.log("INDEX_EXIT=0");
