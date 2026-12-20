import assert from "node:assert/strict";
import test from "node:test";
import { arcaClipboardNoteId, parseArcaClipboardNotes } from "../src/annotation-clipboard.ts";

test("parses the exact Arca v1.4.215 copy format and derives a stable note id", () => {
  const raw = [
    "File: src/b.txt",
    "Line: 2",
    'User comment: "P2-018 acceptance: clarify the added line."',
  ].join("\r\n");
  const first = parseArcaClipboardNotes(raw);
  const second = parseArcaClipboardNotes(raw);
  assert.deepEqual(first, [{
    file: "src/b.txt",
    lineRange: { start: 2, end: 2 },
    body: "P2-018 acceptance: clarify the added line.",
  }]);
  assert.equal(arcaClipboardNoteId(first[0]!), arcaClipboardNoteId(second[0]!));
  assert.match(arcaClipboardNoteId(first[0]!), /^arca-clipboard-[a-f0-9]{32}$/);
});

test("parses multiple line ranges and Arca escape sequences without executing content", () => {
  const raw = [
    "File: src/a b.txt",
    "Lines: 3-5",
    'User comment: "quote: \\"yes\\"\\\\slash\\nnext"',
    "",
    "File: src/c.txt",
    "Line: 1",
    'User comment: "plain"',
  ].join("\n");
  assert.deepEqual(parseArcaClipboardNotes(raw), [
    { file: "src/a b.txt", lineRange: { start: 3, end: 5 }, body: 'quote: "yes"\\slash\nnext' },
    { file: "src/c.txt", lineRange: { start: 1, end: 1 }, body: "plain" },
  ]);
});

test("rejects malformed, unsafe and unsupported clipboard notes", () => {
  assert.throws(() => parseArcaClipboardNotes("not a note"), /缺少 File/);
  assert.throws(() => parseArcaClipboardNotes([
    "File: ../secret.txt", "Line: 1", 'User comment: "x"',
  ].join("\n")), /仓库相对路径/);
  assert.throws(() => parseArcaClipboardNotes([
    "File: src/a.txt", "Lines: 5-3", 'User comment: "x"',
  ].join("\n")), /不能反向/);
  assert.throws(() => parseArcaClipboardNotes([
    "File: src/a.txt", "Source: markdown", "Line: 1", 'User comment: "x"',
  ].join("\n")), /缺少 Line/);
  assert.throws(() => parseArcaClipboardNotes([
    "File: src/a.txt", "Line: 1", 'User comment: "bad \\t escape"',
  ].join("\n")), /格式之外/);
});
