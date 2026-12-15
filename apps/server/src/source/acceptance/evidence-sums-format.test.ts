import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { sumsFileIssues, sumsTextIssues } from "../../../../../scripts/evidence-sums-format.mjs";

// Raised by operator audit 2026-12-01. The seal I wrote for reports/evidence/q43-os/SHA256SUMS.txt held all
// eight records on one line with a hash fused into the preceding filename, and verify:evidence passed it
// because it counted SHA256SUMS files without ever parsing one. The cause was `"string" + $array` in
// PowerShell 5.1 coercing the record list into a single space-joined line before it reached the file. These
// tests hold the replacement rule: one entry per line, separable hash and name, and a name that exists.
// apps/server/src/source/acceptance/<file> -> up six levels is the repository root.
const repoRoot = path.resolve(fileURLToPath(import.meta.url),
  "..", "..", "..", "..", "..", "..");

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);

describe("SHA256SUMS index format guard", () => {
  it("accepts the canonical two-space record, one per line", () => {
    const text = `${HEX_A}  m1-acceptance.json\n${HEX_B}  m1-env.log\n`;
    const { records, problems } = sumsTextIssues(text, "fixture");
    assert.deepEqual(problems, []);
    assert.deepEqual(records.map((record) => record.name), ["m1-acceptance.json", "m1-env.log"]);
  });

  it("accepts the spacing and mode-marker conventions the older seals already use", () => {
    // A guard that forgives only one house style would force a rewrite of sealed indexes the ledger cites by
    // hash, which is the substitution this repository refuses elsewhere. The property is parseability.
    const variants = [
      `${HEX_A}  run.log\n`,      // sha256sum text mode
      `${HEX_A} run.log\n`,       // single space, as three 2026-11 seals were written
      `${HEX_A} *run.log\n`,      // sha256sum binary-mode marker
      `${HEX_A}  *run.log\r\n`,   // CRLF, which PowerShell writers produce
    ];
    for (const text of variants) {
      const { records, problems } = sumsTextIssues(text, "fixture");
      assert.deepEqual(problems, [], text);
      assert.equal(records.length, 1, text);
      assert.equal(records[0]?.name, "run.log", text);
    }
  });

  it("rejects the exact corruption the audit found: every record flattened onto one line", () => {
    const flattened = `${HEX_A}  os-run.log${HEX_B}  os-acceptance.json ${HEX_C}  os-probe-raw.json\n`;
    const { records, problems } = sumsFileIssues(flattened, "q43-os/SHA256SUMS.txt", () => true);
    assert.equal(records.length, 0, "a flattened line must not be read as a record");
    assert.ok(problems.some((problem) => /more than one record on this line/.test(problem)),
      problems.join(" | "));
  });

  it("rejects a record whose named file is not beside the index", () => {
    const { problems } = sumsFileIssues(`${HEX_A}  gone.json\n`, "index", (name) => name !== "gone.json");
    assert.ok(problems.some((problem) => /not in this directory/.test(problem)), problems.join(" | "));
  });

  it("rejects a duplicate name, which would make the index ambiguous", () => {
    const { problems } = sumsTextIssues(`${HEX_A}  run.log\n${HEX_B}  run.log\n`, "index");
    assert.ok(problems.some((problem) => /listed more than once/.test(problem)), problems.join(" | "));
  });

  it("rejects an index that is empty rather than silently sealing nothing", () => {
    assert.ok(sumsTextIssues("\n", "index").problems.some((problem) => /no record at all/.test(problem)));
    // A file with lines but no readable record keeps the reason, which is what points a reader at the shape.
    assert.ok(sumsTextIssues("not a record line\n", "index").problems
      .some((problem) => /not a parseable/.test(problem)));
  });

  it("reads the sealed q43-os index as eight records that all resolve", () => {
    // This is the file the auditor flagged. Before the rewrite it was one line of 727 bytes.
    const file = path.join(repoRoot, "verification", "reports", "evidence", "q43-os", "SHA256SUMS.txt");
    assert.ok(existsSync(file), `missing ${file}`);
    const directory = path.dirname(file);
    const { records, problems } = sumsFileIssues(
      readFileSync(file, "utf8"), "q43-os/SHA256SUMS.txt", (name) => existsSync(path.join(directory, name)),
    );
    assert.deepEqual(problems, [], problems.join(" | "));
    assert.equal(records.length, 8);
    for (const record of records) {
      const sidecar = path.join(directory, `${record.name}.sha256`);
      if (!existsSync(sidecar)) continue;
      const claimed = (readFileSync(sidecar, "utf8").trim().split(/\s+/)[0] ?? "").toLowerCase();
      assert.equal(claimed, record.hash, `${record.name} index and sidecar disagree`);
    }
  });
});
