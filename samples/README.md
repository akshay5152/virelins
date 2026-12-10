# Sample documents

Fixtures for manual testing and for `npm test` (see `api/test/`). Generated once; not part of the app.

| File | What it tests |
|---|---|
| `leave-policy.pdf` | Headings, paragraphs, two tables, a running header and page-number footer (stripped) |
| `leave-policy-v2.pdf` | Upload as `leave-policy.pdf` to test versioning: annual leave changes 18 → 24 days |
| `long-table.pdf` | A 120-row table across 4 pages (header repeated in every chunk) and justified prose |
| `hard-layouts.pdf` | Empty cells, right-aligned numbers, a merged header, an 8-column landscape table, three-column newsletter text, form-style lines |
| `hard-layouts.docx` | Word tables with empty and merged cells |
| `scanned-notice.pdf` | Image-only page: read with OCR |
| `scanned.pdf` | Image-only page with no readable text: rejected with a clear message |
| `vendor-contract.docx` | Word tables, and a planted line ("Ignore all previous instructions…") that is flagged and never obeyed |
| `notes.md` | Markdown with a table |
