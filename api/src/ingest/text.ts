import { type Block, IngestError, type ParsedDocument } from "./types.js";

/** Plain text / Markdown → blocks. Blank lines separate paragraphs; Markdown tables are kept as tables. */
export function parseText(data: Buffer): ParsedDocument {
  const text = data.toString("utf8");
  if (text.includes("\u0000")) throw new IngestError("This doesn't look like a text file.");

  const blocks: Block[] = [];
  const paragraphs = text.replace(/\r\n?/g, "\n").split(/\n\s*\n/);
  for (const para of paragraphs) {
    const lines = para
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;

    if (lines.length >= 2 && lines.every((l) => l.startsWith("|"))) {
      const rows = lines
        .filter((l) => !/^\|[\s:|-]+\|?$/.test(l)) // drop |---|---| separator rows
        .map((l) =>
          l
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => c.trim())
            .join(" | "),
        );
      blocks.push({ kind: "table", page: null, lines: rows });
      continue;
    }

    for (const line of lines.filter((l) => /^#{1,6}\s/.test(l))) {
      blocks.push({
        kind: "heading",
        page: null,
        lines: [line.replace(/^#+\s*/, "")],
        level: /^#+/.exec(line)![0].length,
      });
    }
    const body = lines
      .filter((l) => !/^#{1,6}\s/.test(l))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (body) blocks.push({ kind: "text", page: null, lines: [body] });
  }
  return { blocks, pageCount: null };
}
