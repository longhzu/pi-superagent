import { describe, expect, it } from "vitest";
import { buildIndex, citationsFromCell, parseGateRows, renderIndexMarkdown, type EvidenceFile, type GateRow } from "./evidence-index.js";

const digestOf = (seed: string): string => seed.repeat(64).slice(0, 64);
const file = (relativePath: string, sha256: string): EvidenceFile => ({ relativePath, sha256, bytes: 10 });
const row = (overrides: Partial<GateRow> & { rowId: string }): GateRow => ({
  status: "PASS",
  evidencePaths: [],
  recordedDigests: [],
  ...overrides,
});

describe("parseGateRows", () => {
  it("reads table rows and ignores prose that merely mentions a status", () => {
    const markdown = [
      "| Gate | Status | Evidence | Digest | Env | Notes |",
      "|---|---|---|---|---|---|",
      `| S51 | PASS | \`reports/evidence/m5-local/m5-s51-acceptance.json\` | \`${digestOf("a")}\` | Windows | real TLS |`,
      "",
      "The S99 gate is PASS in spirit but was never run.",
    ].join("\n");
    const rows = parseGateRows(markdown);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.rowId).toBe("S51");
    expect(rows[0]?.evidencePaths).toEqual(["reports/evidence/m5-local/m5-s51-acceptance.json"]);
  });

  it("reads the status column from the header when the table has a description column", () => {
    const markdown = [
      "| Id | Title | Status | Evidence | SHA-256 | Environment | Notes |",
      "|---|---|---|---|---|---|---|",
      `| L8-q5-linux-check | Linux check ran | PASS | \`reports/evidence/x/y.log\` | \`t\` | env | note |`,
    ].join("\n");
    const rows = parseGateRows(markdown);
    expect(rows[0]?.rowId).toBe("L8-q5-linux-check");
    expect(rows[0]?.status).toBe("PASS");
  });

  it("does not read a description cell as a status just because a row looks tabular", () => {
    const markdown = [
      "| Gate | Content | Status | Evidence | SHA-256 | Environment | Notes |",
      "|---|---|---|---|---|---|---|",
      "| S31 | Compaction and budget accounting | NOT_RUN | | | | |",
    ].join("\n");
    const rows = parseGateRows(markdown);
    expect(rows[0]?.status).toBe("NOT_RUN");
  });
});

describe("citationsFromCell", () => {
  it("resolves a bare second filename against the directory of the first path", () => {
    expect(citationsFromCell("`reports/evidence/pc/s1.log`, `s2.log`")).toEqual([
      "reports/evidence/pc/s1.log",
      "reports/evidence/pc/s2.log",
    ]);
  });

  it("ignores placeholders and URLs rather than reporting them as missing artifacts", () => {
    expect(citationsFromCell("`reports/evidence/<runId>/x.json`, `https://example.com/a.md`, `reports/evidence/run-a/b.md`")).toEqual([
      "reports/evidence/run-a/b.md",
    ]);
  });
});

describe("buildIndex", () => {
  it("flags an artifact that disagrees with its own sidecar", () => {
    const path = "reports/evidence/s09.json";
    const digest = digestOf("l");
    const index = buildIndex(
      [row({ rowId: "S09", evidencePaths: [path], recordedDigests: [digest] })],
      [{ relativePath: path, sha256: digest, bytes: 10, sidecarClaim: digestOf("m") }],
    );
    expect(index.rows[0]?.findings.map((finding) => finding.kind)).toContain("SIDECAR_MISMATCH");
  });

  it("flags a cited artifact that does not exist", () => {
    const index = buildIndex([row({ rowId: "S01", evidencePaths: ["reports/evidence/gone.json"], recordedDigests: [digestOf("b")] })], []);
    expect(index.rows[0]?.findings.map((finding) => finding.kind)).toContain("MISSING_FILE");
    expect(index.totals.broken).toBe(1);
  });

  it("flags a recorded digest that no longer matches the bytes", () => {
    const path = "reports/evidence/s02.json";
    const index = buildIndex(
      [row({ rowId: "S02", evidencePaths: [path], recordedDigests: [digestOf("c")] })],
      [file(path, digestOf("d"))],
    );
    expect(index.rows[0]?.findings.map((finding) => finding.kind)).toContain("DIGEST_MISMATCH");
  });

  it("accepts a row whose digest matches the file on disk", () => {
    const path = "reports/evidence/s03.json";
    const digest = digestOf("e");
    const index = buildIndex([row({ rowId: "S03", evidencePaths: [path], recordedDigests: [digest] })], [file(path, digest)]);
    expect(index.rows[0]?.findings).toHaveLength(0);
    expect(index.totals.resolvable).toBe(1);
  });

  it("treats a PASS with no artifact as a defect, but a NOT_RUN with none as honest", () => {
    const index = buildIndex(
      [row({ rowId: "S04" }), row({ rowId: "S05", status: "NOT_RUN" })],
      [],
    );
    expect(index.rows[0]?.findings.map((finding) => finding.kind)).toContain("NO_EVIDENCE");
    expect(index.rows[1]?.findings).toHaveLength(0);
  });

  it("refuses to pair digests to paths when the counts disagree", () => {
    const path = "reports/evidence/s06.json";
    const index = buildIndex(
      [row({ rowId: "S06", evidencePaths: [path], recordedDigests: [digestOf("f"), digestOf("g")] })],
      [file(path, digestOf("f"))],
    );
    expect(index.rows[0]?.findings.map((finding) => finding.kind)).toContain("DIGEST_COUNT_MISMATCH");
    expect(index.rows[0]?.findings.map((finding) => finding.kind)).not.toContain("DIGEST_MISMATCH");
  });

  it("reports a compound status cell rather than grading it", () => {
    const index = buildIndex([row({ rowId: "L4-x", status: "run 1 PASS / run 2 FAIL" })], []);
    expect(index.rows[0]?.findings.map((finding) => finding.kind)).toContain("UNKNOWN_STATUS");
  });

  it("lists sealed artifacts that no row cites, excluding sidecars and the index", () => {
    const index = buildIndex(
      [row({ rowId: "S07", status: "NOT_RUN" })],
      [file("reports/evidence/orphan.json", digestOf("h")), file("reports/evidence/orphan.json.sha256", digestOf("i")), file("reports/evidence/SHA256SUMS.txt", digestOf("j"))],
    );
    expect(index.uncitedFiles).toEqual(["reports/evidence/orphan.json"]);
  });
});

describe("renderIndexMarkdown", () => {
  it("puts unresolvable rows under their own heading so they cannot be scrolled past", () => {
    const index = buildIndex([row({ rowId: "S08", evidencePaths: ["reports/evidence/missing.json"], recordedDigests: [digestOf("k")] })], []);
    const text = renderIndexMarkdown(index, "2026-11-26T20:00:00.000Z");
    expect(text).toContain("## Rows that do not resolve");
    expect(text).toContain("MISSING_FILE");
    expect(text).toContain("## Every row");
  });

  it("states that it grades no gate", () => {
    const text = renderIndexMarkdown(buildIndex([], []), "2026-11-26T20:00:00.000Z");
    expect(text).toContain("does not grade a gate");
  });
});
