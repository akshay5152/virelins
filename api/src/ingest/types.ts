/** A structural piece of a parsed document, in reading order. */
export interface Block {
  kind: "heading" | "text" | "table";
  /** For tables: one string per row, cells separated by " | ". Otherwise a single paragraph. */
  lines: string[];
  /** 1-based page number, or null for formats without pages (DOCX, TXT). */
  page: number | null;
  /** Headings: 1 = top level, when the format says so (Word heading styles, Markdown #). */
  level?: number;
  /** Headings in PDFs: font size, turned into a level by comparing with the other headings. */
  size?: number;
}

export interface ParsedDocument {
  blocks: Block[];
  pageCount: number | null;
}

export interface Chunk {
  index: number;
  kind: "text" | "table";
  heading: string | null;
  /** Headings above this chunk, outermost first ("Chapter 2. Travel › 2.7 General guidance"). */
  headingPath: string | null;
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
}

/** Thrown for problems the user can fix (wrong file type, scanned PDF...). Message is shown to them. */
export class IngestError extends Error {}
