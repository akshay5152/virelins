import { extname } from "node:path";
import { parseDocx } from "./docx.js";
import { parsePdf } from "./pdf.js";
import { parseText } from "./text.js";
import { IngestError, type ParsedDocument } from "./types.js";

export const SUPPORTED_EXTENSIONS = [".pdf", ".docx", ".txt", ".md"] as const;
export type FileKind = "pdf" | "docx" | "text";

const MIME: Record<FileKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  text: "text/plain",
};

/**
 * Decides the file type from its extension AND its first bytes, so a renamed file
 * (e.g. an .exe called report.pdf) is rejected instead of being fed to a parser.
 */
export function detectKind(filename: string, data: Buffer): { kind: FileKind; mime: string } {
  const ext = extname(filename).toLowerCase();
  const head = data.subarray(0, 5).toString("latin1");
  let kind: FileKind | null = null;
  if (ext === ".pdf" && head.startsWith("%PDF-")) kind = "pdf";
  else if (ext === ".docx" && head.startsWith("PK")) kind = "docx";
  else if (ext === ".txt" || ext === ".md") kind = "text";

  if (!kind) {
    throw new IngestError(
      (SUPPORTED_EXTENSIONS as readonly string[]).includes(ext)
        ? "The file's contents don't match its extension. It may be damaged."
        : `Unsupported file type. Upload ${SUPPORTED_EXTENSIONS.join(", ")} files.`,
    );
  }
  return { kind, mime: MIME[kind] };
}

export async function parseFile(kind: FileKind, data: Buffer): Promise<ParsedDocument> {
  switch (kind) {
    case "pdf":
      return parsePdf(data);
    case "docx":
      return parseDocx(data);
    case "text":
      return parseText(data);
  }
}
