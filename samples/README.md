# Sample documents

Fixtures for manual testing and for `npm test` (see `api/test/`). Generated once; not part of the app.

| File | What it tests |
|---|---|
| `leave-policy.pdf` | Headings, paragraphs, two tables, a running header and page-number footer (stripped) |
| `leave-policy-v2.pdf` | Upload as `leave-policy.pdf` to test versioning: annual leave changes 18 → 24 days |
| `long-table.pdf` | A 120-row table across 4 pages (header repeated in every chunk) and justified prose |
| `large-handbook-120.pdf` | A 121-page handbook built around the traps of long documents: superseded vs. current per-diem tables, notice periods for employees vs. contractors, a vendor table split across a page break, and approval limits spread over eight sections (for "list all" questions). Used by `npm run eval:large -w api` and the retrieval tests |
| `buried-facts-120.pdf` | A 120-page handbook with ten facts in the middle of paragraphs on the same topic, every section titled "General guidance" (only the chapter differs), and a hotel-cap table. Tests the sentence index and heading paths (`npm run eval:large -w api`) |
| `hard-layouts.pdf` | Empty cells, right-aligned numbers, a merged header, an 8-column landscape table, three-column newsletter text, form-style lines |
| `hard-layouts.docx` | Word tables with empty and merged cells |
| `scanned-notice.pdf` | Image-only page: read with OCR |
| `scanned.pdf` | Image-only page with no readable text: rejected with a clear message |
| `vendor-contract.docx` | Word tables, and a planted line ("Ignore all previous instructions…") that is flagged and never obeyed |
| `rag-test-document.pdf` | 4-page contract: a section heading at the bottom of a page with its text on the next, two-cell running footers, tables with cells wrapping above their row, a symbol-font character, a prompt-injection paragraph |
| `notes.md` | Markdown with a table |
