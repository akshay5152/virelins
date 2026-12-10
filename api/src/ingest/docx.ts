import mammoth from "mammoth";
import { parse, type HTMLElement } from "node-html-parser";
import { type Block, IngestError, type ParsedDocument } from "./types.js";

/** DOCX → blocks via mammoth's HTML output, which keeps headings, paragraphs and tables. */
export async function parseDocx(data: Buffer): Promise<ParsedDocument> {
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer: data })).value;
  } catch {
    throw new IngestError("This file couldn't be read as a Word document. It may be damaged.");
  }

  const blocks: Block[] = [];
  const root = parse(html);
  for (const el of root.childNodes) {
    if (!("tagName" in el)) continue;
    const node = el as HTMLElement;
    const tag = node.tagName.toLowerCase();
    if (tag === "table") {
      const rows = node
        .querySelectorAll("tr")
        .map((tr) =>
          tr
            .querySelectorAll("th,td")
            // A merged cell spanning several columns is repeated in each, so every row has the
            // same number of cells and values stay under the right header.
            .flatMap((c) => {
              const span = Math.min(Math.max(Number(c.getAttribute("colspan")) || 1, 1), 50);
              return new Array<string>(span).fill(clean(c.text));
            })
            .join(" | "),
        )
        .filter((r) => r.replace(/[|\s]/g, "") !== "");
      if (rows.length) blocks.push({ kind: "table", page: null, lines: rows });
    } else if (/^h[1-6]$/.test(tag)) {
      const text = clean(node.text);
      if (text) blocks.push({ kind: "heading", page: null, lines: [text], level: Number(tag[1]) });
    } else if (tag === "ul" || tag === "ol") {
      for (const li of node.querySelectorAll("li")) {
        const text = clean(li.text);
        if (text) blocks.push({ kind: "text", page: null, lines: [`• ${text}`] });
      }
    } else {
      const text = clean(node.text);
      if (text) blocks.push({ kind: "text", page: null, lines: [text] });
    }
  }
  return { blocks, pageCount: null };
}

function clean(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}
