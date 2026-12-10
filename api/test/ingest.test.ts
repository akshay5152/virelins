// Parser and chunker tests against the documents in samples/. Run: npm test
// Each test pins a bug that was found and fixed, so it can't quietly come back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseFile, detectKind } from "../src/ingest/parse.js";
import { chunkBlocks } from "../src/ingest/chunk.js";
import { findInjectionWarnings } from "../src/ingest/warnings.js";
import type { ParsedDocument } from "../src/ingest/types.js";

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
