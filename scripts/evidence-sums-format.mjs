// SHA256SUMS.txt format guard.
//
// Raised by operator audit 2026-12-01: the seal I wrote for reports/evidence/q43-os/SHA256SUMS.txt held all
// eight records on one line, with one hash fused to the preceding filename. The cause was mine and is worth
// naming because it is a trap a person walks into twice: in PowerShell, `"string" + $array` coerces the array
// to a single space-joined string instead of appending, so the record list arrived already flattened before it
// ever reached the file. The bodies and their `.sha256` sidecars were sound - only the index was unreadable.
//
// An index nobody can parse is not a seal, so this module states the format once and the durability checker
// applies it to every SHA256SUMS.txt in the evidence tree.

// One record per line: 64 lowercase hex characters, a separator, then a name. The separator is accepted as
// one or two spaces, optionally carrying sha256sum's binary-mode marker, because the archive legitimately
// holds all of these: `sha256sum` writes two spaces, three older seals (linux-main-75df9cd,
// panel-clarify-fix, reviewer-json-fix) were written "hash *name". Rewriting them to one house style would
// change sealed files the ledger cites by hash, so the guard holds the property that matters instead: one
// entry per line, hash and name separable, and a name that resolves to a file beside the index.
const RECORD = /^([a-f0-9]{64}) {1,2}\*?(\S(?:.*\S)?)$/;
// A 64-hex run inside the name slot means two records were flattened onto one line, which is exactly the
// corruption this module was raised for.
const FUSED = /[0-9a-f]{64}/;

/**
 * Parse one SHA256SUMS.txt body.
 * @returns {{ records: Array<{ hash: string, name: string }>, problems: string[] }}
 */
export function parseSumsText(text, label = "SHA256SUMS.txt") {
  const records = [];
  const problems = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      // Only the final empty element after a trailing newline is legitimate.
      if (index !== lines.length - 1) problems.push(`${label}:${index + 1}: blank line inside the index`);
      continue;
    }
    const match = RECORD.exec(line);
    if (!match) {
      problems.push(`${label}:${index + 1}: not a parseable "hash, separator, filename" record: ${line.slice(0, 72)}`);
      continue;
    }
    if (FUSED.test(match[2])) {
      problems.push(`${label}:${index + 1}: more than one record on this line: ${line.slice(0, 72)}`);
      continue;
    }
    records.push({ hash: match[1], name: match[2] });
  }
  const sawContent = lines.some((line) => line.trim() !== "");
  if (!sawContent) return { records, problems: [`${label}: index holds no record at all`] };
  // Lines exist but none of them read as a record: keep the per-line reasons, because they name the shape
  // problem (a flattened line, a truncated hash) that an empty-index message would hide.
  if (records.length === 0 && problems.length === 0) problems.push(`${label}: index holds no parseable record`);
  return { records, problems };
}

/** Format problems plus the collisions a readable-but-wrong index can still hide. */
export function sumsTextIssues(text, label = "SHA256SUMS.txt") {
  const { records, problems } = parseSumsText(text, label);
  const seen = new Map();
  for (const record of records) {
    if (seen.has(record.name)) problems.push(`${label}: ${record.name} is listed more than once`);
    seen.set(record.name, record.hash);
  }
  return { records, problems };
}

/**
 * The check the durability walker runs: format, plus every listed name resolving to a file in the same
 * directory. A flattened index parses as one gigantic "name", so this is what catches the audit finding on
 * real bytes rather than only on shape.
 * @param {string} text index contents
 * @param {string} label display path
 * @param {(name: string) => boolean} exists whether that name is present beside the index
 */
export function sumsFileIssues(text, label, exists) {
  const { records, problems } = sumsTextIssues(text, label);
  for (const record of records) {
    if (!exists(record.name)) problems.push(`${label}: records a name that is not in this directory: ${record.name}`);
  }
  return { records, problems };
}
