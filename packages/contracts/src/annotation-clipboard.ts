// Parse the plain-text format copied by Arca v1.4.215's "Copy all notes" action.
// This is deliberately separate from Pi's transport draft: Arca exports a human-readable
// anchor and body, while Pi derives trace metadata (note id, version and time) at import.

export interface ArcaClipboardNote {
  file: string;
  lineRange: { start: number; end: number };
  body: string;
}

const FILE_PREFIX = "File: ";
const USER_COMMENT_PREFIX = 'User comment: "';

function parsePositiveLine(value: string, label: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${label}必须是正整数行号。`);
  const line = Number(value);
  if (!Number.isSafeInteger(line)) throw new Error(`${label}超出行号范围。`);
  return line;
}

function parseAnchor(line: string): { start: number; end: number } {
  if (line.startsWith("Line: ")) {
    const value = parsePositiveLine(line.slice("Line: ".length), "Line");
    return { start: value, end: value };
  }
  if (line.startsWith("Lines: ")) {
    const match = /^([1-9]\d*)-([1-9]\d*)$/.exec(line.slice("Lines: ".length));
    if (!match) throw new Error("Lines 必须是 start-end 形式的正整数行范围。");
    const start = parsePositiveLine(match[1]!, "范围起始行");
    const end = parsePositiveLine(match[2]!, "范围结束行");
    if (start > end) throw new Error("批注的行范围不能反向。");
    return { start, end };
  }
  throw new Error("Arca 行批注缺少 Line 或 Lines。");
}

/** Decode only the escapes Arca itself emits for a quoted user comment. */
function parseQuotedBody(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) {
    throw new Error("User comment 必须由双引号包裹。");
  }
  const inner = value.slice(1, -1);
  let body = "";
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index]!;
    if (character === '"') throw new Error("User comment 中含有未转义的双引号。");
    if (character !== "\\") {
      body += character;
      continue;
    }
    const escaped = inner[index + 1];
    if (escaped === "\\") body += "\\";
    else if (escaped === '"') body += '"';
    else if (escaped === "n") body += "\n";
    else if (escaped === "r") body += "\r";
    else throw new Error("User comment 含有 Arca 格式之外的转义字符。");
    index += 1;
  }
  return body;
}

function fnv1a64(value: string, seed: bigint): string {
  // FNV-1a is used only to derive a stable local dedup id from clipboard text.
  // It is not an authentication primitive.
  const data = new TextEncoder().encode(value);
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  let hash = seed;
  for (const byte of data) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Parse one or more notes copied from Arca's source diff. Markdown notes, file-scope notes
 * and malformed bodies are rejected because Pi v1 accepts only traceable line annotations.
 */
export function parseArcaClipboardNotes(raw: string): ArcaClipboardNote[] {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new Error("请粘贴 Arca 复制的行批注。");
  const lines = trimmed.split(/\r?\n/);
  const notes: ArcaClipboardNote[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    while (cursor < lines.length && lines[cursor]!.trim() === "") cursor += 1;
    if (cursor >= lines.length) break;
    const label = `第 ${notes.length + 1} 条 Arca 批注`;
    const header = lines[cursor]!;
    if (!header.startsWith(FILE_PREFIX)) {
      throw new Error(`${label}缺少 File，或输入不是 Arca 复制的行批注。`);
    }
    const file = header.slice(FILE_PREFIX.length).trim();
    if (!file) throw new Error(`${label}的 File 为空。`);
    if (file.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(file) || file.split(/[\\/]/).includes("..")) {
      throw new Error(`${label}的 File 必须是仓库相对路径。`);
    }
    const lineRange = parseAnchor(lines[cursor + 1] ?? "");
    const commentLine = lines[cursor + 2] ?? "";
    if (!commentLine.startsWith(USER_COMMENT_PREFIX)) {
      throw new Error(`${label}缺少 User comment。`);
    }
    const body = parseQuotedBody(commentLine.slice("User comment: ".length));
    notes.push({ file, lineRange, body });
    cursor += 3;
    if (cursor < lines.length && lines[cursor]!.trim() !== "") {
      throw new Error(`${label}之后缺少分隔空行，或包含不支持的文件级/Markdown 批注字段。`);
    }
  }
  if (notes.length === 0) throw new Error("没有可导入的 Arca 行批注。");
  return notes;
}

/**
 * Stable note id for clipboard text, which intentionally carries no id or version.
 * Two identical exported notes deduplicate; changed text is preserved as a separate note so
 * Pi never silently overwrites an earlier human comment.
 */
export function arcaClipboardNoteId(note: ArcaClipboardNote): string {
  const canonical = [note.file, note.lineRange.start, note.lineRange.end, note.body].join("\0");
  const first = fnv1a64(canonical, 0xcbf29ce484222325n);
  const second = fnv1a64(`pi-arca-note-v1\0${canonical}`, 0x84222325cbf29ce4n);
  return `arca-clipboard-${first}${second}`;
}
