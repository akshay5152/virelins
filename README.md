# Virelins — Chat With Your Documents

Sign up, upload your documents, and ask questions in plain language. Answers come only from your documents, with inline citations pointing to the exact source passage, version, and page — and your documents are visible only to you.

---

## Run it

### With Docker (one command)

```bash
cp .env.example .env      # then set GEMINI_API_KEY and JWT_SECRET (32+ chars)
docker compose up --build
```

Open http://localhost:3000. The first start downloads two small local models (~35 MB embeddings, ~23 MB reranker) into a Docker volume; later starts reuse them.

Try it with the files in `samples/` (see `samples/README.md`), or your own documents.

### Tests and code quality

```bash
npm test              # parser, chunking, injection-warning and citation tests against samples/
npm run lint          # ESLint (typescript-eslint with type-aware rules, React hooks, Next.js)
npm run format        # Prettier
npm run check         # everything: format check, lint, typecheck, tests
```

### Local development

Requires Node 20+ and PostgreSQL 16 with `pgvector` (Docker's `db` service or a hosted Postgres).

```bash
cp .env.example .env      # set GEMINI_API_KEY, JWT_SECRET, DATABASE_URL
npm install
npm run db:up             # skip if using a hosted Postgres
npm run dev               # api on :4000, web on :3000
```

> **OCR in local development:** scanned PDFs need `pdftoppm` (poppler) and `tesseract` on your PATH. Docker includes them; without them, scanned PDFs are rejected with a clear message.

> **Testing without network or Gemini quota:** Set `EMBEDDING_PROVIDER=hash` (with `RETRIEVAL_MIN_SCORE=0.25`) and run `node scripts/mock-gemini.mjs` with `GEMINI_BASE_URL=http://localhost:4999`. Sample test documents are in `samples/` (see `samples/README.md`).

---

## Project structure

```
api/                      Express 5 + TypeScript
  migrations/             SQL schema (users, documents, versions, chunks + pgvector, chat, summaries)
  src/
    routes/               auth.ts, documents.ts (upload, versions, overview, delete), chat.ts
    ingest/               pdf.ts, docx.ts, text.ts (parsers) -> chunk.ts -> embeddings.ts -> pipeline.ts
                          warnings.ts (flags instruction-like text on upload)
    chat/                 retrieve.ts (hybrid search) -> answer.ts (grounded prompt, citations) -> llm.ts (Gemini)
                          summarize.ts (document overview)
    middleware/, lib/     auth guard, JWT cookie, errors
    config.ts, db.ts      env validation, Postgres pool
web/                      Next.js (App Router) + Tailwind
  src/app/                pages: workspace, login, signup
  src/components/         DocumentsPanel, ChatPanel, Answer, OverviewCard, AuthForm
  src/lib/api.ts          typed client for the API
samples/                  test documents for each requirement (see samples/README.md)
scripts/mock-gemini.mjs   fake Gemini for offline testing
docker-compose.yml        db (Postgres + pgvector), api, web
```

Requests flow one way: `routes -> ingest/chat -> db`. Parsers are pure functions (file in, blocks out), which is what made the table and header/footer bugs easy to test in isolation. The full conventions are in [`CLAUDE.md`](CLAUDE.md).

---

## How it works

1. **Auth & isolation (`api/src/routes/auth.ts`, `api/src/middleware/requireAuth.ts`)**
   - Email/password signup and login using `bcrypt` (cost 12, dummy hash check on unknown emails) and `httpOnly` JWT session cookies.
   - Next.js rewrites `/api/*` to Express so cookies stay same-origin with no CORS surface.
   - Every database query touching documents, versions, chunks, summaries, or messages filters by `user_id` from `currentUserId(req)`. Unauthorized/missing resources return `404` to prevent ID probing.

2. **Ingestion & table-aware parsing (`api/src/ingest/`)**
   - Accepts `.pdf`, `.docx`, `.txt`, and `.md`, validated by both extension and magic bytes (`detectKind`). Files are parsed in memory; the original upload is not stored (only the extracted text, chunks and embeddings). The one exception is OCR, which writes page images to a temporary folder that is deleted as soon as OCR finishes.
   - **PDFs (`pdf.ts`)**: Reconstructs lines from positioned `pdfjs-dist` text fragments, detects table columns via horizontal gaps, merges wrapped multi-line table cells, separates 2-column prose from tables, strips repeated running headers/footers across pages, and falls back to local OCR (`pdftoppm` + `tesseract`, installed in the API Docker image) for scanned PDFs (up to 30 pages). Cells are placed under the header column they sit beneath, so empty cells stay empty instead of shifting values into the wrong column; merged Word cells are repeated across the columns they span. Newsletter-style text in 2 to 4 columns is read column by column. Column-prose detection deliberately errs towards "table": misreading a table as prose would break which cell belongs to which row, while the reverse only costs formatting.
   - **Chunking (`chunk.ts`)**: Text is packed into ~1,100-char chunks with sentence-boundary overlap (~200 chars). Tables are never mixed with prose; long tables are split by row with the header row repeated on every chunk (including across page breaks).
   - **Local embeddings (`embeddings.ts`)**: Uses `Xenova/bge-small-en-v1.5` (384 dims) locally via `@huggingface/transformers` + ONNX so document text never leaves the server for indexing and large uploads don't hit API rate limits.
   - **Prompt-injection warning (`warnings.ts`)**: Scans chunks on ingest for instruction-like patterns (e.g. `"ignore previous instructions"`) and surfaces warnings to the user.

3. **Versioning (`api/migrations/001_init.sql`, `api/src/routes/documents.ts`)**
   - Uploading a file with the same name (or targeting an existing `documentId`) creates a new `document_version`.
   - Retrieval joins strictly on `documents.current_version_id = chunks.version_id` so superseded versions can never leak into new answers.
   - Past chat messages whose cited version is no longer current are flagged `outdated` in the UI and excluded from LLM conversation history.

4. **Hybrid retrieval & grounded answering (`api/src/chat/`)**
   - **Retrieval (`retrieve.ts`)**: Combines pgvector cosine similarity (`hnsw`) and Postgres full-text search (`tsvector` over `heading || content`) using Reciprocal Rank Fusion (RRF), plus previous-question context for follow-ups.
   - **Relevance gate** (`retrieve.ts`, `rerank.ts`): decides whether to call the LLM at all.
     - _Clear yes_: every question word matches a passage, an exact code/number from the question appears ("E1067", "Q3"; a bare "2" doesn't count), or vector similarity is at least `RETRIEVAL_MIN_SCORE` (0.62).
     - _Borderline_: similarity between 0.50 and 0.62, or a match on a name only ("Tokyo"). A small local cross-encoder (`ms-marco-MiniLM-L-6-v2`, ~23 MB) reads the question and passages together and decides. It only runs for these cases, so most questions don't pay for it. If it can't load, the gate falls back to a 0.58 similarity cutoff.
     - _Otherwise_: "not found", without calling the LLM.
   - **Keyword ranking uses word rarity (IDF)**: a match on a rare word ("Engineering") outweighs matches on common ones ("company"), and a strong keyword hit is guaranteed a place in what the model sees.
   - **How the gate was calibrated** (real models, 12 documents in 5 formats including a 30-page report, a scanned notice and overlapping policies):
     - Tuning set: 65 questions about the documents (many paraphrased) and 30 off-topic ones. The passage holding the answer reached the model for 65/65; 30/30 off-topic questions were stopped.
     - Fresh set written after the last change and run once: 15/15 and 14/15. The leak ("What is the GDP of India?") had high similarity to a report chapter; the reranker scored it irrelevant but isn't consulted above 0.62. Gemini then has to cite or say not found, and uncited answers are rejected.
     - History: the first guess (0.45, similarity only) let half the off-topic questions through. Similarity alone overlaps (real table questions can score lower than off-topic ones), which is why borderline cases go to the reranker.
   - **Grounded generation (`answer.ts`, `llm.ts`)**: Chunks are wrapped in escaped `<source>` blocks marked as untrusted data. Every factual sentence must cite `[n]`; invalid/out-of-range citations are stripped, and responses with zero valid citations are rejected as `not_found`.
   - **Document overviews (`summarize.ts`)**: Generates a cached per-version summary (covering up to 120k chars evenly sampled across the document) with citations and coverage percentage.

5. **Real deletion (`api/src/routes/documents.ts`)**
   - `DELETE /documents/:id` hard-deletes the document row (`ON DELETE CASCADE` removes all versions, chunks, embeddings, and cached summaries) and scrubs `content` and `citations` (`status = 'removed'`) on any chat messages that cited that document.

---

## Decisions & trade-offs

- **Built, not assembled**: the RAG pipeline (parsing, chunking, hybrid search, relevance gate, citation checks, versioning, deletion) is written directly, with no LangChain, LlamaIndex or "chat with your docs" template. Gemini is used only to write the final answer from passages our code has already selected, and the answer is checked before it is shown.
- **Local embeddings (`bge-small-en-v1.5`) vs. hosted embedding API**: Chosen for privacy (raw chunks aren't sent to an external embedding endpoint) and zero quota/rate-limit issues on large uploads. Trade-off: ~35 MB embedding model plus a ~23 MB reranker downloaded on first run (cached in a Docker volume) and slower CPU indexing on very large files compared to batched cloud APIs.
- **Hybrid retrieval (pgvector + `tsvector` + RRF) in Postgres vs. external vector DB**: Keeps relational ownership (`user_id`), versioning (`current_version_id`), and cascading deletes atomic in one ACID transaction without syncing a separate vector store.
- **Two guards around the LLM vs. always-answer**: before it, a relevance gate decides whether the documents can answer at all (keyword match, similarity, and a small reranker for borderline cases); after it, an answer with no valid citation is replaced by "not found". Trade-off: some answerable but oddly phrased questions get "not found". That is the failure the users asked for ("a wrong answer is worse than no answer").
- **What leaves the server**: documents are parsed, embedded and reranked locally, and stored only in our Postgres. To write an answer, the question and the few selected passages (not whole documents) are sent to the Gemini API. This is the one point where document text leaves our infrastructure; a deployment that can't accept that would swap in a self-hosted model behind the same `llm.ts` interface. On Gemini's free tier, Google's terms allow submitted content to be used to improve its products and read by human reviewers, and advise against sending confidential information. Real users' documents therefore need the paid tier (billing enabled) or a self-hosted model; the free tier is fine for this demo's sample documents.
- **Hard delete + message scrubbing vs. soft delete**: Ensures deleted documents and anything quoted from them are genuinely gone, at the cost of no "undo" / trash bin.
- **Direct Gemini REST client vs. SDK**: Minimal dependency footprint with explicit retry/backoff and model fallback (`LLM_MODELS`) for free-tier 429/5xx resilience.

---

## What we chose not to build (and why)

- **Unbounded OCR / Vision LLM parsing for scanned PDFs**: Scanned PDFs up to 30 pages are handled via local `pdftoppm` + `tesseract` OCR. Larger scanned PDFs or handwriting would require a dedicated async worker queue or vision model, which we left out for v1.
- **Streaming SSE responses**: Post-generation citation validation (`keepValidCitations`) strips invalid citations and drops uncited answers before showing them; buffering the response avoids flashing unverified text to the user.
- **Document sharing / workspaces**: Explicitly out of scope given the strict single-user privacy requirement.
- **Password reset, email verification, 2FA**: standard account features, but none of them is what the users asked about; the session itself is secure (httpOnly cookie, bcrypt, rate-limited login).
- **More file types (Excel, PowerPoint, images, HTML)**: the brief's users talk about PDFs, contracts and policies; PDF, Word, text and Markdown cover those. Unsupported types are rejected with a clear message.
- **Background job queue (Redis/BullMQ)**: In-process async ingestion (`enqueueIngest`) avoids extra infrastructure for v1, though an in-flight upload won't survive a server restart.

---

## Biggest product risks

1. **Documents we haven't seen**: every layout tested here works (multi-page and empty-cell tables, right-aligned numbers, multi-column text, scans), but real bank statements, invoices and government forms have layouts no heuristic parser fully covers. A misread table is the most likely source of a wrong-but-cited answer. Next step: a layout model or table-extraction service for PDFs the heuristics flag as uncertain.
2. **False "not found"**: the gate is calibrated on ~100 questions over 12 documents. Other domains and phrasings will shift similarity scores; too strict hides real answers, too loose sends irrelevant passages to the LLM (still caught by the citation check). Next step: log gate decisions (not content) and recalibrate on real usage.
3. **Indirect prompt injection**: passages are wrapped as untrusted data, the model is told never to follow them, and suspicious text is flagged on upload, but no prompt-level defence is complete against a determined attacker writing the document.
4. **Third-party LLM**: selected passages go to Gemini (see decisions). Free-tier quotas and model retirements can also make answers unavailable; the app retries, falls back across `LLM_MODELS`, and shows a clear "busy" message instead of failing silently.
5. **Single-process ingestion**: parsing, OCR and embedding run inside the API process. Large concurrent uploads compete for CPU and memory, and an upload in progress during a restart is marked failed (the user re-uploads). Scaling out needs a worker queue.

---

## AI setup & reflection

- **Tool**: Claude (Claude Code) for planning, implementation and testing; I reviewed the changes and directed the testing.
- **Project instructions**: [`CLAUDE.md`](CLAUDE.md): stack, folder structure, the six non-negotiable rules taken from the user quotes, offline testing setup and conventions.
- **Main prompts inside the app**: the answering prompt (`SYSTEM_PROMPT` in `api/src/chat/answer.ts`), the overview prompt (`api/src/chat/summarize.ts`) and the shared rule that document text is untrusted data (`UNTRUSTED_SOURCES_RULE`).
- **One place the AI was wrong & how I caught it**: The AI wrote a header/footer filter for PDFs that removes lines repeated across pages (running titles, page numbers). To match "Page 1" with "Page 2" it ignored digits, and in a long employee table, rows like `E1067 | Pune | ...` look alike once digits are ignored, so real table rows were deleted as if they were footers. Nothing crashed; answers about those rows would simply have been "not found". I caught it by generating a 120-row table PDF and counting the IDs that came out of the parser: some were missing. The fix limits header/footer removal to single-cell lines at the same position on the page, and a test (`api/test/ingest.test.ts`) now asserts all 120 rows survive.
  - A second instance: a later two-column-prose heuristic treated a genuine two-column table with long cells (clause | obligation) as two paragraphs, separating each obligation from its clause. A test PDF built for that case showed it; the rule now requires a long first line and wrapped-sentence continuations, and otherwise keeps the table.
  - A third: the AI reported that the relevance gate stopped 30/30 off-topic questions. Re-running on the full document set showed 3 got through; it had measured after deleting a document. Two were bugs (a lone "2" in "World War 2" counted as an exact code match; a name-only match like "Tokyo" passed automatically), now fixed and covered by the reranker step.

## Demo video

_[TODO: link]_. Ends with the decision I'd defend hardest: **no answer without a source.** The app refuses to answer when retrieval finds nothing relevant, and rejects any answer the model can't cite. It sometimes says "not found" when the answer exists, and I'd keep that trade-off.
