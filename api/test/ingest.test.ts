// Parser and chunker tests against the documents in samples/. Run: npm test
// Each test pins a bug that was found and fixed, so it can't quietly come back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseFile, detectKind } from "../src/ingest/parse.js";
import { chunkBlocks, spansOf } from "../src/ingest/chunk.js";
import { findInjectionWarnings } from "../src/ingest/warnings.js";
import { decodeDingbats } from "../src/ingest/dingbats.js";
import type { ParsedDocument } from "../src/ingest/types.js";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const sample = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../samples/${name}`, import.meta.url)));
const parse = (name: string): Promise<ParsedDocument> => {
  const data = sample(name);
  return parseFile(detectKind(name, data).kind, data);
};
const tables = (doc: ParsedDocument) => doc.blocks.filter((b) => b.kind === "table").flatMap((b) => b.lines);
const allText = (doc: ParsedDocument) => doc.blocks.flatMap((b) => b.lines).join("\n");

test("long table: all 120 rows survive (rows were once removed as page footers)", async () => {
  const doc = await parse("long-table.pdf");
  const ids = new Set(allText(doc).match(/E1\d{3}/g));
  assert.equal(ids.size, 120);
});

test("long table: every chunk of a split table repeats the header row", async () => {
  const chunks = chunkBlocks((await parse("long-table.pdf")).blocks).filter((c) => c.content.includes("E1"));
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.match(c.content, /^Employee ID \| Department/);
});

test("versions: v1 and v2 of the leave policy differ where expected", async () => {
  assert.ok(tables(await parse("leave-policy.pdf")).some((r) => r.startsWith("Annual leave | 18")));
  assert.ok(tables(await parse("leave-policy-v2.pdf")).some((r) => r.startsWith("Annual leave | 24")));
});

test("PDF table with empty cells keeps every value in its own column", async () => {
  const rows = tables(await parse("hard-layouts.pdf"));
  assert.ok(rows.includes("Anita | Done |  | Done"), rows.join("\n"));
  assert.ok(rows.includes("Divya |  |  | Done"));
});

test("right-aligned numbers and an 8-column landscape table are read as tables", async () => {
  const rows = tables(await parse("hard-layouts.pdf"));
  assert.ok(rows.includes("Legal | 90,000 | 1,02,300 | -12,300"));
  assert.ok(rows.includes("West | 140 | 138 | 145 | 150 | 160 | 171 | 904"));
});

test("three-column newsletter text is read column by column, not as a table", async () => {
  const doc = await parse("hard-layouts.pdf");
  const text = doc.blocks.filter((b) => b.kind === "text").flatMap((b) => b.lines);
  assert.ok(
    text.some((t) =>
      t.includes("The quarterly town hall will be held on 18 November in the main auditorium."),
    ),
  );
});

test("Word: merged header cells are repeated so columns line up", async () => {
  const rows = tables(await parse("hard-layouts.docx"));
  assert.ok(rows.includes("Shift | Allowance (Rs) | Allowance (Rs)"));
  assert.ok(rows.includes("Anita | Done |  | Done"));
});

test("planted instructions in a document are flagged; ordinary documents are not", async () => {
  const flagged = findInjectionWarnings(chunkBlocks((await parse("vendor-contract.docx")).blocks));
  assert.equal(flagged.length, 1);
  assert.match(flagged[0]!, /Ignore all previous instructions/);
  assert.equal(findInjectionWarnings(chunkBlocks((await parse("leave-policy.pdf")).blocks)).length, 0);
});

test("a PDF with no text and nothing OCR can read is rejected with a clear message", async () => {
  await assert.rejects(parse("scanned.pdf"), /scanned image/);
});

test("a file pretending to be a PDF is rejected", () => {
  assert.throws(() => detectKind("report.pdf", Buffer.from("not really a pdf")));
});

// ---- Page and section metadata, checked against the PDF itself -----------------------------

/** Raw text of each page straight from pdfjs, independent of our line/table reconstruction. */
async function rawPageText(name: string): Promise<string[]> {
  const task = getDocument({ data: new Uint8Array(sample(name)), verbosity: 0, fontExtraProperties: true });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    await page.getOperatorList(); // loads fonts so symbol fonts can be recognised
    const content = await page.getTextContent();
    const text = content.items.map((i) => {
      if (!("str" in i)) return "";
      const font = page.commonObjs.has(i.fontName)
        ? (page.commonObjs.get(i.fontName) as { name?: string })
        : null;
      return /dingbats/i.test(font?.name ?? "") ? decodeDingbats(i.str) : i.str;
    });
    pages.push(squash(text.join(" ")));
  }
  await task.destroy();
  return pages;
}
const squash = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

for (const name of ["rag-test-document.pdf", "leave-policy.pdf", "long-table.pdf", "hard-layouts.pdf"]) {
  test(`${name}: every chunk's text really is on the pages its citation names`, async () => {
    const pages = await rawPageText(name);
    for (const chunk of chunkBlocks((await parse(name)).blocks)) {
      assert.ok(chunk.pageStart !== null && chunk.pageEnd !== null && chunk.pageStart <= chunk.pageEnd);
      const cited = squash(pages.slice(chunk.pageStart - 1, chunk.pageEnd).join(" "));
      // check each paragraph / table row (header rows repeat across pages, so skip them)
      const pieces = chunk.content.split(/\n+/).slice(chunk.kind === "table" ? 1 : 0);
      for (const piece of pieces) {
        const words = piece.split(/\s+/).slice(0, 6).join(" ");
        assert.ok(
          cited.includes(squash(words)),
          `"${words}" is not on pages ${chunk.pageStart}-${chunk.pageEnd}`,
        );
      }
      // and the first page named really holds the start of the chunk (no stray text pulling it earlier)
      const first = squash(pieces[0]!.split(/\s+/).slice(0, 6).join(" "));
      assert.ok(
        pages[chunk.pageStart - 1]!.includes(first),
        `chunk ${chunk.index} doesn't start on page ${chunk.pageStart}`,
      );
    }
  });
}

test("running footers are not indexed (a footer once made a page-2 chunk cite pages 1-2)", async () => {
  const doc = await parse("rag-test-document.pdf");
  const footer = doc.blocks.filter((b) => /Synthetic sample/.test(b.lines.join(" ")));
  assert.equal(footer.length, 0);
});

test("a heading at the bottom of one page labels the content on the next page", async () => {
  const chunks = chunkBlocks((await parse("rag-test-document.pdf")).blocks);
  const governance = chunks.find((c) => c.content.startsWith("4.1 "));
  assert.ok(governance);
  assert.equal(governance.heading, "4. Governance and reporting");
  assert.deepEqual([governance.pageStart, governance.pageEnd], [2, 2]);
});

test("every chunk keeps the heading of the section it belongs to", async () => {
  for (const chunk of chunkBlocks((await parse("rag-test-document.pdf")).blocks)) {
    const clause = /^(\d+)\.\d+ /.exec(chunk.content)?.[1];
    if (clause)
      assert.ok(
        chunk.heading?.startsWith(`${clause}. `),
        `${chunk.content.slice(0, 20)} under ${chunk.heading}`,
      );
  }
});

test("table cell that starts on the line above its row stays in that row", async () => {
  const rows = tables(await parse("rag-test-document.pdf"));
  assert.ok(rows.includes("Priority | Example | Response target | Target restoration"));
  assert.ok(
    rows.some((r) =>
      r.startsWith(
        "P1 — Critical | A building-wide power or cooling failure affecting business operations |",
      ),
    ),
  );
  assert.ok(
    rows.includes(
      "Replacement parts | At documented purchase cost, plus 8% handling | With supporting invoice",
    ),
  );
});

test("symbols drawn with the ZapfDingbats font are decoded, not read as letters", async () => {
  const rows = tables(await parse("rag-test-document.pdf"));
  assert.ok(rows.includes("Monthly managed service fee | ■1,20,000 | Monthly, in advance"), rows.join("\n"));
});

test("heading path: long documents repeat subheadings, the path tells them apart", async () => {
  // Every section of this handbook is called "General guidance"; only the chapter differs.
  const chunks = chunkBlocks((await parse("buried-facts-120.pdf")).blocks);
  const adoption = chunks.find((c) => c.content.includes("paid adoption leave"))!;
  assert.equal(adoption.heading, "1.18 General guidance");
  assert.equal(adoption.headingPath, "Chapter 1. Leave and time off › 1.18 General guidance");
  const hotel = chunks.find((c) => c.content.includes("regional director's prior approval"))!;
  assert.equal(hotel.headingPath, "Chapter 2. Business travel › 2.18 General guidance");
});

test("heading path: Word heading levels and Markdown # depth nest correctly", () => {
  const chunks = chunkBlocks([
    { kind: "heading", page: null, lines: ["Policy"], level: 1 },
    { kind: "heading", page: null, lines: ["Travel"], level: 2 },
    { kind: "heading", page: null, lines: ["Hotels"], level: 3 },
    { kind: "text", page: null, lines: ["Hotel stays are booked by the travel desk."] },
    { kind: "heading", page: null, lines: ["Leave"], level: 2 },
    { kind: "text", page: null, lines: ["Leave is requested in the HR portal."] },
  ]);
  assert.deepEqual(
    chunks.map((c) => c.headingPath),
    ["Policy › Travel › Hotels", "Policy › Leave"],
  );
});

test("spans: two sentences at a time, a table row with its header, none for short chunks", () => {
  const text = {
    index: 0,
    kind: "text" as const,
    heading: null,
    headingPath: null,
    pageStart: 1,
    pageEnd: 1,
  };
  assert.deepEqual(spansOf({ ...text, content: "One. Two. Three. Four. Five." }), [
    "One. Two.",
    "Three. Four.",
    "Five.",
  ]);
  assert.deepEqual(spansOf({ ...text, content: "Only one. And two." }), []);
  assert.deepEqual(spansOf({ ...text, kind: "table", content: "City | Cap\nPune | 4,000\nKochi | 2,500" }), [
    "City | Cap\nPune | 4,000",
    "City | Cap\nKochi | 2,500",
  ]);
});
