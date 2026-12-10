import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api.js";
import { decodeDingbats } from "./dingbats.js";
import { type Block, IngestError, type ParsedDocument } from "./types.js";

const execFileAsync = promisify(execFile);

// pdfjs needs its bundled data for the 14 standard PDF fonts (Helvetica, ZapfDingbats, ...) to
// measure text widths correctly and to know which font a fragment uses.
const STANDARD_FONTS = `${dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"))}/standard_fonts/`;

/**
 * PDF → blocks, keeping table structure.
 *
 * pdfjs gives positioned text fragments, not lines or tables. We rebuild them:
 *  1. group fragments into lines by their y position;
 *  2. inside a line, a wide horizontal gap means a new table cell;
 *  3. consecutive lines with 2+ cells and a similar cell count form a table;
 *  4. other lines become paragraphs (split on large vertical gaps) or headings (larger font);
 *  5. lines repeated on most pages (running headers, footers, page numbers) are dropped.
 */

interface Line {
  cells: string[];
  cellStarts: number[];
  cellEnds: number[];
  y: number;
  fontSize: number;
}

interface PageLines {
  page: number;
  height: number;
  lines: Line[];
}

const CELL_GAP = 1.0; // gap (in font sizes) that starts a new table cell; justified prose stays below this
const WORD_GAP = 0.12; // gap (in font sizes) that means a space between fragments

export async function parsePdf(data: Buffer): Promise<ParsedDocument> {
  const task = getDocument({
    data: new Uint8Array(data),
    disableFontFace: true,
    useSystemFonts: false,
    standardFontDataUrl: STANDARD_FONTS,
    fontExtraProperties: true, // keeps each font's real name, so symbol fonts can be decoded
    verbosity: 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    await task.destroy().catch(() => {});
    const name = (err as Error).name;
    if (name === "PasswordException") {
      throw new IngestError("This PDF is password-protected. Remove the password and upload it again.");
    }
    throw new IngestError("This file couldn't be read as a PDF. It may be damaged.");
  }

  try {
    const pages: PageLines[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items = content.items.filter((i): i is TextItem => "str" in i && i.str.trim() !== "");
      const symbolFonts = await findSymbolFonts(page, items);
      const decoded = items.map((i) =>
        symbolFonts.has(i.fontName) ? { ...i, str: decodeDingbats(i.str) } : i,
      );
      pages.push({ page: p, height: page.getViewport({ scale: 1 }).height, lines: toLines(decoded) });
      page.cleanup();
    }

    const totalChars = pages.reduce(
      (n, pg) => n + pg.lines.reduce((m, l) => m + l.cells.join("").length, 0),
      0,
    );
    if (totalChars < 20) {
      const ocrBlocks = await ocrPdf(data, doc.numPages);
      if (!ocrBlocks) {
        throw new IngestError(
          "No text found in this PDF. It looks like a scanned image; OCR could not extract readable text.",
        );
      }
      return { blocks: ocrBlocks, pageCount: doc.numPages };
    }

    removeRunningHeadersAndFooters(pages);
    const bodySize = medianFontSize(pages);
    const blocks = pages.flatMap((pg) => toBlocks(pg, bodySize));
    return { blocks, pageCount: doc.numPages };
  } finally {
    await task.destroy();
  }
}

/**
 * Names of the fragments' fonts that are ZapfDingbats. pdfjs only exposes a font's real name
 * after the page's drawing operations have been parsed, so do that only if the page has a
 * fragment that could be a symbol (short and not an ordinary word).
 */
async function findSymbolFonts(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof getDocument>["promise"]>["getPage"]>>,
  items: TextItem[],
): Promise<Set<string>> {
  const candidates = new Set(items.filter((i) => i.str.trim().length <= 3).map((i) => i.fontName));
  if (candidates.size === 0) return new Set();
  await page.getOperatorList();
  const symbol = new Set<string>();
  for (const name of candidates) {
    const font = page.commonObjs.has(name) ? (page.commonObjs.get(name) as { name?: string }) : null;
    if (font?.name && /zapfdingbats|dingbats/i.test(font.name)) symbol.add(name);
  }
  return symbol;
}

function toLines(items: TextItem[]): Line[] {
  const frags = items.map((i) => ({
    str: i.str,
    x: i.transform[4] as number,
    y: i.transform[5] as number,
    width: i.width,
    size: Math.abs(i.transform[3] as number) || i.height || 10,
  }));
  // top of page first, then left to right
  frags.sort((a, b) => b.y - a.y || a.x - b.x);

  const rows: (typeof frags)[] = [];
  for (const f of frags) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0]!.y - f.y) < Math.max(row[0]!.size, f.size) * 0.5) row.push(f);
    else rows.push([f]);
  }

  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    const cells: string[] = [];
    const cellStarts: number[] = [];
    const cellEnds: number[] = [];
    let current = "";
    let currentStart = row[0]!.x;
    let prevEnd = -Infinity;
    for (const f of row) {
      const gap = f.x - prevEnd;
      if (current && gap > f.size * CELL_GAP) {
        cells.push(current.trim());
        cellStarts.push(currentStart);
        cellEnds.push(prevEnd);
        current = f.str;
        currentStart = f.x;
      } else if (current && gap > f.size * WORD_GAP && !current.endsWith(" ") && !f.str.startsWith(" ")) {
        current += " " + f.str;
      } else {
        if (!current) currentStart = f.x;
        current += f.str;
      }
      prevEnd = f.x + f.width;
    }
    if (current.trim()) {
      cells.push(current.trim());
      cellStarts.push(currentStart);
      cellEnds.push(prevEnd);
    }
    const sizes = row.map((f) => f.size).sort((a, b) => a - b);
    return { cells, cellStarts, cellEnds, y: row[0]!.y, fontSize: sizes[Math.floor(sizes.length / 2)]! };
  });
}

function lineText(line: Line): string {
  return line.cells.join("  ");
}

/**
 * Drops running headers and footers ("Company | Confidential ... Page 3") so they don't become
 * part of a chunk. Left in, a footer at the bottom of page 1 opens the chunk that continues on
 * page 2, and the citation wrongly says "pages 1-2".
 *
 * A line counts as a header/footer only if it is
 *  - one of the first/last two lines of its page,
 *  - inside the top or bottom margin band of the page, and
 *  - repeated at the same position on at least half the pages (minimum 2),
 * comparing text with digits normalised ("Page 3 of 40" ~ "Page 4 of 40"). Any number of cells
 * is allowed (a footer often has a title on the left and the page number far right); the margin
 * band is what keeps body table rows, which can look alike once digits are ignored, safe.
 */
function removeRunningHeadersAndFooters(pages: PageLines[]): void {
  if (pages.length < 2) return;
  const MARGIN = 0.1; // top/bottom 10% of the page height
  const inMargin = (l: Line, height: number) => l.y <= height * MARGIN || l.y >= height * (1 - MARGIN);
  const key = (l: Line) => {
    const text = lineText(l);
    return text.length <= 160 ? `${Math.round(l.y / 4)}:${text.replace(/\d+/g, "#").toLowerCase()}` : null;
  };
  const isEdge = (pg: PageLines, i: number) => i < 2 || i >= pg.lines.length - 2;

  const counts = new Map<string, number>();
  for (const pg of pages) {
    const seen = new Set<string>();
    pg.lines.forEach((l, i) => {
      const k = isEdge(pg, i) && inMargin(l, pg.height) ? key(l) : null;
      if (k) seen.add(k);
    });
    for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = Math.max(2, Math.ceil(pages.length * 0.5));
  const repeated = new Set([...counts].filter(([, n]) => n >= threshold).map(([k]) => k));
  if (repeated.size === 0) return;
  for (const pg of pages) {
    pg.lines = pg.lines.filter((l, i) => {
      if (!isEdge(pg, i) || !inMargin(l, pg.height)) return true;
      const k = key(l);
      return !(k && repeated.has(k));
    });
  }
}

function medianFontSize(pages: PageLines[]): number {
  const sizes = pages.flatMap((pg) => pg.lines.map((l) => l.fontSize)).sort((a, b) => a - b);
  return sizes[Math.floor(sizes.length / 2)] ?? 10;
}

function toBlocks({ page, lines }: PageLines, bodySize: number): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // Table: 2+ consecutive lines that each have 2+ cells with a similar count,
    // plus any wrapped single-cell continuation lines aligned with a column.
    if (line.cells.length >= 2) {
      const tableRows: { cells: string[]; starts: number[]; y: number; fontSize: number }[] = [
        { cells: [...line.cells], starts: [...line.cellStarts], y: line.y, fontSize: line.fontSize },
      ];
      const columns = line.cells.map((_, k) => ({ start: line.cellStarts[k]!, end: line.cellEnds[k]! }));
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j]!;
        const prevRow = tableRows[tableRows.length - 1]!;
        // A row with fewer cells than the header has empty cells (or wrapped text). Place each
        // cell under the header column it sits beneath, so "Anita | Done |  | Done" doesn't
        // collapse into "Anita | Done | Done" and shift answers into the wrong column.
        if (next.cells.length >= 2 && next.cells.length < columns.length) {
          const placed = placeInColumns(next, columns);
          if (placed) {
            tableRows.push({
              cells: placed.cells,
              starts: placed.starts,
              y: next.y,
              fontSize: next.fontSize,
            });
            j++;
            continue;
          }
        }
        if (next.cells.length >= 2 && Math.abs(next.cells.length - line.cells.length) <= 1) {
          tableRows.push({
            cells: [...next.cells],
            starts: [...next.cellStarts],
            y: next.y,
            fontSize: next.fontSize,
          });
          j++;
          continue;
        }
        // Cell text that starts on the line *above* its row: a two-line cell whose neighbours are
        // vertically centred, e.g. "A building-wide power or cooling failure affecting" above
        // "P1 — Critical | business operations | 30 minutes | 4 hours". The partial line is closer
        // to the row below than to the row above; prepend it to that row's cell in the same column.
        const after = lines[j + 1];
        if (
          next.cells.length < columns.length &&
          after &&
          after.cells.length >= 2 &&
          next.y - after.y <= next.fontSize * 1.6 &&
          next.y - after.y < prevRow.y - next.y
        ) {
          const partial = placeInColumns(next, columns);
          const row = after.cells.length < columns.length ? placeInColumns(after, columns) : null;
          const target =
            row ??
            (after.cells.length === columns.length
              ? { cells: [...after.cells], starts: [...after.cellStarts] }
              : null);
          if (partial && target) {
            partial.cells.forEach((text, k) => {
              if (text) target.cells[k] = `${text} ${target.cells[k] ?? ""}`.trim();
            });
            tableRows.push({
              cells: target.cells,
              starts: target.starts,
              y: after.y,
              fontSize: after.fontSize,
            });
            j += 2;
            continue;
          }
        }
        // Wrapped cell: single-cell line closely below the previous row, aligned with a table column,
        // and followed by another multi-cell row (or aligned to a non-first column).
        if (
          next.cells.length === 1 &&
          prevRow.y - next.y <= prevRow.fontSize * 1.6 &&
          next.cellStarts[0] !== undefined
        ) {
          const col = findNearestColumn(prevRow.starts, next.cellStarts[0], prevRow.fontSize * 2.0);
          const nextIsTable = (lines[j + 1]?.cells.length ?? 0) >= 2;
          if (col !== -1 && (col > 0 || nextIsTable)) {
            prevRow.cells[col] = `${prevRow.cells[col]} ${next.cells[0]}`.trim();
            prevRow.y = next.y;
            j++;
            continue;
          }
        }
        break;
      }
      if (tableRows.length >= 2) {
        if (isColumnProse(tableRows)) {
          // Newspaper-style columns: read each column top to bottom, then the next one.
          for (let k = 0; k < tableRows[0]!.cells.length; k++) {
            const text = joinWrappedLines(tableRows.map((r) => r.cells[k] ?? "").filter(Boolean));
            if (text) blocks.push({ kind: "text", page, lines: [text] });
          }
        } else {
          blocks.push({ kind: "table", page, lines: tableRows.map((r) => r.cells.join(" | ")) });
        }
        i = j;
        continue;
      }
    }

    const text = lineText(line);
    if (line.fontSize >= bodySize * 1.2 && text.length <= 120) {
      blocks.push({ kind: "heading", page, lines: [text], size: line.fontSize });
      i++;
      continue;
    }

    // Paragraph: keep adding lines until a large vertical gap, a heading or a table.
    const para: string[] = [text];
    let prev = line;
    i++;
    while (i < lines.length) {
      const next = lines[i]!;
      const gap = prev.y - next.y;
      const startsTable = next.cells.length >= 2 && (lines[i + 1]?.cells.length ?? 0) >= 2;
      const isHeading = next.fontSize >= bodySize * 1.2 && lineText(next).length <= 120;
      if (gap > prev.fontSize * 1.8 || startsTable || isHeading) break;
      para.push(lineText(next));
      prev = next;
      i++;
    }
    blocks.push({ kind: "text", page, lines: [joinWrappedLines(para)] });
  }
  return blocks;
}

/** Joins visually wrapped lines, repairing words hyphenated across a line break. */
export function joinWrappedLines(lines: string[]): string {
  return lines
    .reduce((acc, line) => {
      if (!acc) return line;
      if (/[a-z]-$/.test(acc) && /^[a-z]/.test(line)) return acc.slice(0, -1) + line;
      return `${acc} ${line}`;
    }, "")
    .replace(/\s+/g, " ")
    .trim();
}

function findNearestColumn(starts: number[], x: number, tolerance: number): number {
  let bestIdx = -1;
  let bestDist = tolerance;
  for (let k = 0; k < starts.length; k++) {
    const dist = Math.abs(starts[k]! - x);
    if (dist <= bestDist) {
      bestDist = dist;
      bestIdx = k;
    }
  }
  return bestIdx;
}

/**
 * Puts each cell of a row under the header column it overlaps most (or whose centre is nearest),
 * leaving the other columns empty. Returns null if the row doesn't line up with the header:
 * two cells in one column, or a cell far from every column.
 */
function placeInColumns(
  row: Line,
  columns: { start: number; end: number }[],
): { cells: string[]; starts: number[] } | null {
  const cells = columns.map(() => "");
  const starts = columns.map((c) => c.start);
  const centre = (a: number, b: number) => (a + b) / 2;
  const gaps = columns
    .slice(1)
    .map((c, k) => centre(c.start, c.end) - centre(columns[k]!.start, columns[k]!.end));
  const tolerance = Math.max(Math.min(...gaps) * 0.6, row.fontSize * 2);
  let last = -1;
  for (let k = 0; k < row.cells.length; k++) {
    const s = row.cellStarts[k]!,
      e = row.cellEnds[k]!;
    let best = -1,
      bestOverlap = 0,
      bestDist = Infinity;
    columns.forEach((c, idx) => {
      const overlap = Math.min(e, c.end) - Math.max(s, c.start);
      const dist = Math.abs(centre(s, e) - centre(c.start, c.end));
      if (overlap > bestOverlap || (bestOverlap <= 0 && overlap <= 0 && dist < bestDist)) {
        best = idx;
        bestOverlap = Math.max(overlap, 0);
        bestDist = dist;
      }
    });
    if (best <= last) return null; // cells must move left to right through distinct columns
    if (bestOverlap <= 0 && bestDist > tolerance) return null;
    cells[best] = row.cells[k]!;
    starts[best] = s;
    last = best;
  }
  return { cells, starts };
}

/**
 * Heuristic: 2-4 columns of flowing prose laid out side by side (a newsletter, a two-column
 * paper) rather than a table. Misreading a table as prose breaks the pairing between its cells
 * (wrong answers), while misreading prose as a table only costs formatting, so this errs
 * towards "table":
 * - 4+ rows, each column's lines mostly long (a short header like "Clause | Obligation" = table);
 * - in every column, most lines continue a sentence from the line above (start lowercase).
 */
function isColumnProse(rows: { cells: string[] }[]): boolean {
  const n = rows[0]!.cells.length;
  if (rows.length < 4 || n < 2 || n > 4) return false;
  for (let k = 0; k < n; k++) {
    const col = rows.map((r) => r.cells[k] ?? "").filter(Boolean);
    if (col.length < 3) return false;
    // the last line of a paragraph may be short; every other line must be long
    if (!col.slice(0, -1).every((line) => line.length >= 20)) return false;
    const rest = col.slice(1);
    if (rest.filter((line) => /^[a-z(,;]/.test(line)).length < rest.length / 2) return false;
  }
  return true;
}

const MAX_OCR_PAGES = 30;

/** Fallback for scanned/image-only PDFs using poppler (pdftoppm) + tesseract. */
async function ocrPdf(data: Buffer, numPages: number): Promise<Block[] | null> {
  if (numPages > MAX_OCR_PAGES) {
    throw new IngestError(
      `This scanned PDF has ${numPages} pages; OCR is limited to ${MAX_OCR_PAGES} pages per upload.`,
    );
  }
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "virelins-ocr-"));
    const pdfPath = join(dir, "input.pdf");
    await writeFile(pdfPath, data);
    await execFileAsync("pdftoppm", ["-png", "-r", "150", pdfPath, join(dir, "page")], { timeout: 60_000 });
    const files = (await readdir(dir)).filter((f) => f.startsWith("page") && f.endsWith(".png")).sort();
    const blocks: Block[] = [];
    let totalChars = 0;
    for (let idx = 0; idx < files.length; idx++) {
      const { stdout } = await execFileAsync("tesseract", [join(dir, files[idx]!), "stdout", "--psm", "3"], {
        timeout: 30_000,
      });
      const paragraphs = stdout
        .split(/\r?\n\s*\r?\n/)
        .map((p) => p.replace(/\s+/g, " ").trim())
        .filter(Boolean);
      for (const p of paragraphs) {
        totalChars += p.length;
        blocks.push({ kind: "text", page: idx + 1, lines: [p] });
      }
    }
    return totalChars >= 20 ? blocks : null;
  } catch {
    // pdftoppm/tesseract not installed or failed
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
