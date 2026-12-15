#!/usr/bin/env node
// Raise must close. Establishes that every CARD-* id mentioned anywhere under verification/ is registered,
// owned, and either closed with a pointer or left open with an observable closing condition. See
// verification/RAISE-MUST-CLOSE.md. This is a floor: it proves an open loop was written down, not that the
// loop was characterised correctly.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const root = path.resolve(import.meta.dirname, "..", "verification");
const ID = /\bCARD-[A-Z0-9][A-Z0-9-]*\b/g;
// A closing pointer is something a reader could go and check: a hash, a commit, a file, or a named test.
const POINTER = /(?:\b[0-9a-f]{12,64}\b|`?[\w./-]+\.(?:mjs|ts|json|log|md|ps1)`?|\btest\b|npm run [\w:-]+)/i;
const OPEN_WORDS = /\b(open|blocked|not started|waiting|approved, not)\b/i;
const CLOSED_WORDS = /\b(done|closed|implemented|fixed|merged|re-anchored)\b/i;

function files(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "evidence" || entry.name === "legacy") continue;
      files(p, out);
    } else if (/\.(md|json)$/.test(entry.name)) out.push(p);
  }
  return out;
}

const sources = files(root).filter((p) => !p.includes(`${path.sep}reports${path.sep}evidence${path.sep}`)).sort();
const mentions = new Map();
const registerRows = new Map();

/**
 * Card ids and report filenames collide: `reports/CARD-PANEL-CLARIFY-FIX-2026-11-26.md` contains a token that
 * looks exactly like a card id. Matching it as one would invent missing register rows out of filenames, so a
 * token is only a mention when it is not a path segment and not followed by a file extension.
 */
function cardIds(text) {
  const found = [];
  for (const m of text.matchAll(ID)) {
    const before = text[m.index - 1] ?? "";
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 6);
    if (before === "/" || before === "\\") continue;
    if (/^\.(md|json|log|txt|html)/.test(after)) continue;
    found.push(m[0]);
  }
  return found;
}

for (const p of sources) {
  const text = readFileSync(p, "utf8");
  for (const id of cardIds(text)) {
    if (!mentions.has(id)) mentions.set(id, new Set());
    mentions.get(id).add(path.relative(root, p));
  }
  if (!/FOLLOWUP-CARDS/.test(path.basename(p))) continue;
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 2 || !/^CARD-/.test(cells[0])) continue;
    const status = cells.find((c, i) => i > 0 && OPEN_WORDS.test(c) === false && CLOSED_WORDS.test(c))
      ?? cells.find((c, i) => i > 0 && OPEN_WORDS.test(c));
    // Last occurrence in document order wins, because a register is maintained by appending a dated section
    // that restates the card. Keying on cell count instead would let the older, wider row shadow the newer
    // narrower one, and the checker would then audit a status the register has already superseded.
    registerRows.set(cells[0], { id: cells[0], cells, status: status || "", last: cells[cells.length - 1] });
  }
}

const problems = [];
for (const [id, where] of [...mentions].sort()) {
  const row = registerRows.get(id);
  if (!row) {
    problems.push(`${id} is referenced in ${[...where].join(", ")} but has no row in any FOLLOWUP-CARDS register`);
    continue;
  }
  const ownerInput = row.last.replace(/`/g, "").trim();
  if (ownerInput === "" || /^(n\/a|none|tbd|[.-])$/i.test(ownerInput.replace(/\.$/, ""))) {
    if (OPEN_WORDS.test(row.status)) problems.push(`${id} is open (${row.status}) with no owner or next input named`);
  }
  if (CLOSED_WORDS.test(row.status) && !OPEN_WORDS.test(row.status) && !POINTER.test(row.cells.join(" "))) {
    problems.push(`${id} claims ${row.status} but cites no artifact, commit, file or test as the pointer`);
  }
}

const registeredButUncited = [...registerRows.keys()].filter((id) => !mentions.has(id)).sort();
console.log(`card-closure: ${mentions.size} ids referenced across ${sources.length} files, ${registerRows.size} registered`);
for (const id of registeredButUncited) console.log(`  note: ${id} is registered but not referenced in GATES.md (fine if it lives only in a report)`);
if (problems.length) {
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  console.log(`CARD_CLOSURE=FAIL (${problems.length} problems)`);
  process.exit(1);
}
console.log("every referenced card is registered; open cards name an owner; closed cards name a pointer");
console.log("CARD_CLOSURE=PASS");
