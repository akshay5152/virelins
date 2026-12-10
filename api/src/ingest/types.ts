/** A structural piece of a parsed document, in reading order. */
export interface Block {
  kind: "heading" | "text" | "table";
  /** For tables: one string per row, cells separated by " | ". Otherwise a single paragraph. */
  lines: string[];
  /** 1-based page number, or null for formats without pages (DOCX, TXT). */
  page: number | null;
}

export interface ParsedDocument {
  blocks: Block[];
  pageCount: number | null;
}

export interface Chunk {
  index: number;
  kind: "text" | "table";
  heading: string | null;
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
}

/** Thrown for problems the user can fix (wrong file type, scanned PDF...). Message is shown to them. */
export class IngestError extends Error {}
