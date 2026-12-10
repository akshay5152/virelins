import type { Block, Chunk } from "./types.js";

/**
 * Blocks → retrieval chunks.
 *
 * - Text: paragraphs are packed up to TARGET chars; a paragraph that is too long is split on
 *   sentence boundaries. The last sentence of a chunk is repeated at the start of the next
 *   (overlap) so an answer that straddles a boundary is still found.
 * - Tables: never mixed with text. Split by rows, and the header row is repeated in every
 *   piece, so "the value in column X" stays meaningful in each chunk.
 * - Every chunk remembers the nearest heading above it, the full path of headings
 *   ("Chapter 2. Travel › 2.7 General guidance": long documents repeat subheadings, and the
 *   path is what tells them apart), and the pages it spans (for citations).
 */

const TARGET = 1100;
const MAX = 1600;
const OVERLAP = 200;

/** Outermost levels are dropped beyond this; the nearest headings matter most. */
const PATH_DEPTH = 3;

export function chunkBlocks(blocks: Block[]): Chunk[] {
  const chunks: Chunk[] = [];
  const levelOf = headingLevels(blocks);
  let heading: string | null = null;
  let path: { level: number; text: string }[] = [];
  const headingPath = () =>
    path.length
      ? path
          .slice(-PATH_DEPTH)
          .map((h) => h.text)
          .join(" › ")
      : null;
  let buf: string[] = [];
  let bufLen = 0;
  let pageStart: number | null = null;
  let pageEnd: number | null = null;

  const push = (c: Omit<Chunk, "index" | "headingPath">) =>
    chunks.push({ ...c, headingPath: headingPath(), index: chunks.length });

  const flush = (keepOverlap: boolean) => {
    if (!buf.length) return;
    const content = buf.join("\n\n");
    push({ kind: "text", heading, content, pageStart, pageEnd });
    if (keepOverlap) {
      const tail = lastSentences(content, OVERLAP);
      buf = tail ? [tail] : [];
      bufLen = tail.length;
      pageStart = pageEnd;
    } else {
      buf = [];
      bufLen = 0;
      pageStart = pageEnd = null;
    }
  };

  const addText = (text: string, page: number | null) => {
    if (pageStart === null) pageStart = page;
    pageEnd = page ?? pageEnd;
    buf.push(text);
    bufLen += text.length + 2;
  };

  // A table that runs onto the next page arrives as a second table block with no header.
  // If a table block directly follows another with the same column count, reuse its header.
  let previousTable: { header: string; columns: number } | null = null;

  for (const block of blocks) {
    if (block.kind === "heading") {
      flush(false);
      heading = block.lines[0] ?? heading;
      if (block.lines[0]) {
        const level = levelOf(block);
        path = [...path.filter((h) => h.level < level), { level, text: block.lines[0] }];
      }
      previousTable = null;
      continue;
    }

    if (block.kind === "table") {
      flush(false);
      const columns = columnCount(block.lines[0] ?? "");
      let rows = block.lines;
      if (previousTable && previousTable.columns === columns && rows[0] !== previousTable.header) {
        rows = [previousTable.header, ...rows];
      }
      previousTable = { header: rows[0] ?? "", columns };
      for (const content of splitTable(rows)) {
        push({ kind: "table", heading, content, pageStart: block.page, pageEnd: block.page });
      }
      continue;
    }
    previousTable = null;

    const text = block.lines.join(" ");
    for (const piece of text.length > MAX ? splitSentences(text, TARGET) : [text]) {
      if (bufLen + piece.length > TARGET && bufLen > OVERLAP) flush(true);
      addText(piece, block.page);
    }
  }
  flush(false);
  return chunks;
}

/**
 * Level of each heading: as given (Word, Markdown), or for PDFs by font size, the largest size
 * being level 1. Sizes within half a point count as the same level.
 */
function headingLevels(blocks: Block[]): (block: Block) => number {
  const sizes = [
    ...new Set(
      blocks
        .filter((b) => b.kind === "heading" && b.level === undefined && b.size)
        .map((b) => Math.round(b.size! * 2)),
    ),
  ].sort((a, b) => b - a);
  return (block) => block.level ?? (block.size ? sizes.indexOf(Math.round(block.size * 2)) + 1 : 1);
}

function columnCount(row: string): number {
  return row.split(" | ").length;
}

function splitTable(rows: string[]): string[] {
  const [header, ...body] = rows;
  if (!header) return [];
  if (!body.length) return [header];
  const out: string[] = [];
  let current: string[] = [];
  let len = header.length;
  for (const row of body) {
    if (current.length && len + row.length > TARGET) {
      out.push([header, ...current].join("\n"));
      current = [];
      len = header.length;
    }
    current.push(row);
    len += row.length + 1;
  }
  if (current.length) out.push([header, ...current].join("\n"));
  return out;
}

const SENTENCE = /[^.!?]+(?:[.!?]+["')\]]*|$)\s*/g;

function splitSentences(text: string, target: number): string[] {
  const sentences = text.match(SENTENCE) ?? [text];
  const out: string[] = [];
  let current = "";
  for (const s of sentences) {
    if (current && current.length + s.length > target) {
      out.push(current.trim());
      current = "";
    }
    // a single "sentence" longer than MAX (e.g. no punctuation): hard split
    if (s.length > MAX) {
      for (let i = 0; i < s.length; i += target) out.push(s.slice(i, i + target).trim());
      continue;
    }
    current += s;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function lastSentences(text: string, maxLen: number): string {
  const sentences = text.match(SENTENCE) ?? [];
  let tail = "";
  for (let i = sentences.length - 1; i >= 0; i--) {
    const next = sentences[i]! + tail;
    if (next.length > maxLen) break;
    tail = next;
  }
  return tail.trim();
}

/**
 * Short spans of a chunk for the sentence-level index: two sentences of text at a time, or a
 * table's header plus one row. A chunk of two sentences or fewer gets none: it is short already.
 */
export function spansOf(chunk: Chunk): string[] {
  if (chunk.kind === "table") {
    const [header, ...rows] = chunk.content.split("\n");
    return rows.length > 1 ? rows.map((row) => `${header}\n${row}`) : [];
  }
  const sentences = (chunk.content.match(SENTENCE) ?? []).map((s) => s.trim()).filter(Boolean);
  if (sentences.length <= 2) return [];
  const spans: string[] = [];
  for (let i = 0; i < sentences.length; i += 2) spans.push(sentences.slice(i, i + 2).join(" "));
  return spans;
}
