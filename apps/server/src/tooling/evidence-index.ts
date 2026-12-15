// Evidence index for gate S64.
//
// S64 is not "write a document", it is "every cited artifact still resolves to the bytes that were graded".
// This module does that walk and nothing else: it never assigns a status, it only reports whether a claim
// in GATES.md is checkable. A gate that is NOT_RUN stays NOT_RUN here; an unresolvable citation is reported
// as a defect in the record, which is the only way the index adds information instead of reassurance.

export interface GateRow {
  readonly rowId: string;
  readonly status: string;
  readonly evidencePaths: readonly string[];
  readonly recordedDigests: readonly string[];
}

export interface EvidenceFile {
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
  /** The digest written in the artifact's own `.sha256` sidecar, when one exists. */
  readonly sidecarClaim?: string;
}

export type CitationFinding =
  | { readonly kind: "OK"; readonly detail: string }
  | { readonly kind: "NO_EVIDENCE"; readonly detail: string }
  | { readonly kind: "MISSING_FILE"; readonly detail: string }
  | { readonly kind: "DIGEST_MISMATCH"; readonly detail: string }
  | { readonly kind: "DIGEST_COUNT_MISMATCH"; readonly detail: string }
  | { readonly kind: "SIDECAR_MISMATCH"; readonly detail: string }
  | { readonly kind: "UNKNOWN_STATUS"; readonly detail: string };

export interface GateAudit extends GateRow {
  readonly findings: readonly CitationFinding[];
  readonly resolvable: boolean;
}

export interface EvidenceIndex {
  readonly rows: readonly GateAudit[];
  readonly files: readonly EvidenceFile[];
  readonly uncitedFiles: readonly string[];
  readonly totals: {
    readonly rows: number;
    readonly resolvable: number;
    readonly broken: number;
    readonly byStatus: Readonly<Record<string, number>>;
  };
}

const KNOWN_STATUSES = new Set(["PASS", "FAIL", "NOT_RUN"]);
const DIGEST = /\b[0-9a-f]{64}\b/g;
// Mirrors scripts/verify-gates-citations.mjs deliberately: same extension set, same sibling convention, same
// rule that digests pair with citations only when the counts agree. Two grammars would let a row pass one
// checker and fail the other, which is worse than having no index.
const CITATION = /`([^`]+\.(?:json|log|txt|md|zip|js|jsonl))`/g;

/** A bare filename belongs to the directory of the first cited path, the convention GATES.md rows use. */
export function citationsFromCell(cellText: string): string[] {
  const raw = [...cellText.matchAll(CITATION)]
    .map((match) => match[1] as string)
    // Placeholders such as `a05-*-production.json` or `runs/<id>/x.json` name a family of files, not one
    // artifact, so they are skipped instead of being reported as missing.
    .filter((value) => !/[{<*>]/.test(value) && !value.startsWith("http"));
  const anchor = raw.find((value) => value.includes("/"))?.split("/").slice(0, -1).join("/") ?? "reports/evidence";
  const resolved = raw.map((value) => (value.includes("/") ? value : `${anchor}/${value}`));
  return [...new Set(resolved)];
}

interface ColumnMap {
  readonly status: number;
  readonly evidence: number;
  readonly digest: number;
}
function columnsOf(headerCells: readonly string[]): ColumnMap | null {
  const status = headerCells.findIndex((cell) => /^status$/i.test(cell));
  if (status < 0) return null;
  const evidence = headerCells.findIndex((cell) => /evidence|artifact/i.test(cell));
  const digest = headerCells.findIndex((cell) => /sha|digest|hash/i.test(cell));
  if (evidence < 0) return null;
  return { status, evidence, digest: digest >= 0 ? digest : evidence + 1 };
}

export function parseGateRows(markdown: string): GateRow[] {
  const rows: GateRow[] = [];
  let columns: ColumnMap | null = null;
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (!trimmed.startsWith("|")) { columns = null; continue; }
    const cells = trimmed.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 3) continue;
    const next = (lines[index + 1] ?? "").trim();
    // The separator row shares its pipes with adjacent cells, so the body is (dash|colon spaces + one pipe)
    // repeated after a leading pipe; requiring a pair to open and close its own pipe never matches "|---|---|".
    const looksLikeHeader = /^\|(?:[\s:-]+\|)+$/.test(next) && !/^(S\d{2}|A\d{2}|[A-Z]{1,10}\d*-[-A-Za-z0-9]+)$/.test(cells[0] ?? "");
    if (looksLikeHeader) { columns = columnsOf(cells); continue; }
    if (columns === null) continue;
    const rowId = cells[0] ?? "";
    if (!/^(S\d{2}|A\d{2}|[A-Z]{1,10}\d*-[-A-Za-z0-9]+)$/.test(rowId)) continue;
    const status = cells[columns.status] ?? "";
    // Only the evidence column holds citations and only the digest column holds recorded hashes. Reading the
    // notes column too swept ordinary file names like `src/calc.js` into the citation set, which reported a
    // PASS row as pointing at a missing artifact.
    const evidencePaths = citationsFromCell(cells[columns.evidence] ?? "");
    const cellText = columns.digest === columns.evidence + 1
      ? `${cells[columns.evidence] ?? ""} ${cells[columns.digest] ?? ""}`
      : (cells[columns.digest] ?? "");
    rows.push({
      rowId,
      status,
      evidencePaths,
      recordedDigests: [...new Set(cellText.match(DIGEST) ?? [])],
    });
  }
  return rows;
}

export function auditRows(rows: readonly GateRow[], files: ReadonlyMap<string, EvidenceFile>): GateAudit[] {
  return rows.map((row) => {
    const findings: CitationFinding[] = [];
    if (!KNOWN_STATUSES.has(row.status)) findings.push({ kind: "UNKNOWN_STATUS", detail: `Status "${row.status}" is outside PASS/FAIL/NOT_RUN.` });
    // A PASS without an artifact is the exact shape of a claim that cannot be checked, so it is a defect
    // in the record rather than an empty but acceptable citation list.
    if (row.status === "PASS" && row.evidencePaths.length === 0) {
      findings.push({ kind: "NO_EVIDENCE", detail: "Row is graded PASS but cites no artifact." });
    }
    for (const candidate of row.evidencePaths) {
      const file = files.get(candidate);
      if (file === undefined) findings.push({ kind: "MISSING_FILE", detail: `Cited artifact does not exist: ${candidate}` });
      else if (file.sidecarClaim !== undefined && file.sidecarClaim !== file.sha256) {
        findings.push({ kind: "SIDECAR_MISMATCH", detail: `${candidate} hashes ${file.sha256} but its sidecar claims ${file.sidecarClaim}.` });
      }
    }
    if (row.evidencePaths.length > 0 && row.recordedDigests.length > 0 && row.recordedDigests.length !== row.evidencePaths.length) {
      findings.push({
        kind: "DIGEST_COUNT_MISMATCH",
        detail: `${row.recordedDigests.length} digest(s) recorded for ${row.evidencePaths.length} cited artifact(s).`,
      });
    }
    // A digest is checked only when the row cites exactly one artifact per digest, otherwise pairing is a
    // guess and a guessed match is worse than an unverified one.
    if (row.evidencePaths.length === row.recordedDigests.length && row.evidencePaths.length > 0) {
      row.evidencePaths.forEach((candidate, index) => {
        const file = files.get(candidate);
        const recorded = row.recordedDigests[index];
        if (file === undefined || recorded === undefined) return;
        if (file.sha256 !== recorded) findings.push({ kind: "DIGEST_MISMATCH", detail: `${candidate} hashes ${file.sha256}, recorded ${recorded}.` });
      });
    }
    return { ...row, findings, resolvable: findings.length === 0 };
  });
}

export function buildIndex(rows: readonly GateRow[], files: readonly EvidenceFile[]): EvidenceIndex {
  const byPath = new Map(files.map((file) => [file.relativePath, file]));
  const audited = auditRows(rows, byPath);
  const cited = new Set(rows.flatMap((row) => [...row.evidencePaths]));
  const byStatus: Record<string, number> = {};
  for (const row of audited) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  return {
    rows: audited,
    files,
    uncitedFiles: files
      .filter((file) => !cited.has(file.relativePath) && !file.relativePath.endsWith(".sha256") && !file.relativePath.endsWith("SHA256SUMS.txt"))
      .map((file) => file.relativePath),
    totals: {
      rows: audited.length,
      resolvable: audited.filter((row) => row.resolvable).length,
      broken: audited.filter((row) => !row.resolvable).length,
      byStatus,
    },
  };
}

/** Renders the index. Every row that fails to resolve is listed twice: once in the body, once in the header. */
export function renderIndexMarkdown(index: EvidenceIndex, generatedAt: string): string {
  const broken = index.rows.filter((row) => !row.resolvable);
  const lines = [
    "# Evidence index",
    "",
    `Generated ${generatedAt} by \`npm run accept:m6:index\`. This index does not grade a gate; it records`,
    "whether each graded row resolves to bytes that exist and hash as claimed.",
    "",
    `- Rows: ${index.totals.rows}`,
    `- Resolvable: ${index.totals.resolvable}`,
    `- Broken citations: ${index.totals.broken}`,
    `- Evidence files walked: ${index.files.length}`,
    `- Files on disk that no row cites: ${index.uncitedFiles.length}`,
    "",
    `Status counts: ${Object.entries(index.totals.byStatus).map(([status, count]) => `${status}=${count}`).join(", ")}`,
    "",
  ];
  if (broken.length > 0) {
    lines.push("## Rows that do not resolve", "", "| Row | Status | Finding | Detail |", "|---|---|---|---|");
    for (const row of broken) {
      for (const finding of row.findings) lines.push(`| ${row.rowId} | ${row.status} | ${finding.kind} | ${finding.detail} |`);
    }
    lines.push("");
  }
  if (index.uncitedFiles.length > 0) {
    lines.push("## Sealed artifacts no row cites", "");
    for (const file of index.uncitedFiles) lines.push(`- ${file}`);
    lines.push("");
  }
  lines.push("## Every row", "", "| Row | Status | Citations | Digests | Resolves |", "|---|---|---|---|---|");
  for (const row of index.rows) {
    lines.push(`| ${row.rowId} | ${row.status} | ${row.evidencePaths.length} | ${row.recordedDigests.length} | ${row.resolvable ? "yes" : "no"} |`);
  }
  return `${lines.join("\n")}\n`;
}
