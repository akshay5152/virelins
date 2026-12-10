# Virelins — Chat With Your Documents

Sign up, upload your documents, and ask questions in plain language. Answers come only from your documents, with inline citations pointing to the exact source passage, version, and page — and your documents are visible only to you.

---

## Run it

### With Docker (one command)

```bash
cp .env.example .env      # then set GEMINI_API_KEY and JWT_SECRET (32+ chars); NVIDIA_API_KEY is an optional backup
docker compose up --build
```

Open http://localhost:3000 and create an account (name, mobile number, email, password). The first start downloads two small local models (~35 MB embeddings, ~23 MB reranker) into a Docker volume; later starts reuse them.

`LLM_MODELS` is tried in order; check which models your key offers with `curl "https://generativelanguage.googleapis.com/v1beta/models?key=$GEMINI_API_KEY"` (the default is `gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-4-hydrogen`).

**Before deploying** (the server's `.env`):

- `COOKIE_SECURE=true` when the site is served over HTTPS, so the session cookie is never sent over plain HTTP.
- A long random `JWT_SECRET` (32+ characters), different from your local one.
- Keep the database private: `docker-compose.yml` publishes Postgres on `127.0.0.1` only; don't open port 5432 in the server's firewall.
- After changing the answering prompt, clear stored answers once (`DELETE FROM answer_cache;`): the cache doesn't know the prompt changed.

Try it with the files in `samples/` (see `samples/README.md`), or your own documents.

### Tests and code quality

```bash
npm test              # parser, chunking, injection-warning and citation tests against samples/
npm run lint          # ESLint (typescript-eslint with type-aware rules, React hooks, Next.js)
npm run format        # Prettier
npm run check         # everything: format check, lint, typecheck, tests
npm run eval:large -w api   # two 120-page accuracy checks with the real models (look-alikes, split tables, list questions, buried facts)
npm run eval:answers -w api # 22 questions on samples/rag-test-document.pdf through the real LLM (needs a key in .env and Postgres): figures, cited pages, follow-up, list, prompt injection, "not specified" and not-found answers
```

### Local development

Requires Node 20+ and PostgreSQL 16 with `pgvector` (Docker's `db` service or a hosted Postgres).

```bash
cp .env.example .env      # set GEMINI_API_KEY (or NVIDIA_API_KEY), JWT_SECRET, DATABASE_URL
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
  migrations/             SQL schema (users, documents, versions, chunks + sentence spans + pgvector, chat, summaries, answer cache)
  src/
    routes/               auth.ts, documents.ts (upload, versions, overview, delete), chat.ts
    ingest/               pdf.ts, docx.ts, text.ts (parsers) -> chunk.ts -> embeddings.ts -> pipeline.ts
                          warnings.ts (flags instruction-like text on upload)
    chat/                 retrieve.ts (hybrid search) -> answer.ts (grounded prompt, citations) -> llm.ts (Gemini, NVIDIA backup)
                          rerank.ts (cross-encoder), cache.ts (answer cache), summarize.ts (document overview)
    middleware/, lib/     auth guard, JWT cookie, errors
    config.ts, db.ts      env validation, Postgres pool
  test/                   parser, retrieval, answer, LLM failover and sign-up tests (npm test)
  scripts/                eval-large.ts (long documents, real models), eval-answers.ts (real LLM answers)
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
   - Sessions: JWT signed with `JWT_SECRET` (the API refuses to start with fewer than 32 characters), verified as HS256 only, valid 7 days. The cookie is `httpOnly` (scripts can't read it), `sameSite=lax` (not sent on cross-site form posts) and `secure` when `COOKIE_SECURE=true`. Sign-in and sign-up allow 20 attempts per 15 minutes per IP, and a wrong password and an unknown email get the same message in the same time. `helmet` sets the standard security headers.
   - Sign-up also asks for a name (shown in the header instead of the email) and a mobile number (10–15 digits, stored as digits with an optional leading `+`). The mobile number is account information only: the app sends no SMS and has no phone login.
   - Next.js rewrites `/api/*` to Express so cookies stay same-origin with no CORS surface.
   - Every database query touching documents, versions, chunks, summaries, or messages filters by `user_id` from `currentUserId(req)`. Unauthorized/missing resources return `404` to prevent ID probing.

2. **Ingestion & table-aware parsing (`api/src/ingest/`)**
   - Accepts `.pdf`, `.docx`, `.txt`, and `.md`, validated by both extension and magic bytes (`detectKind`). Files are parsed in memory; the original upload is not stored (only the extracted text, chunks and embeddings). The one exception is OCR, which writes page images to a temporary folder that is deleted as soon as OCR finishes.
   - **PDFs (`pdf.ts`)**: Reconstructs lines from positioned `pdfjs-dist` text fragments, detects table columns via horizontal gaps, merges wrapped multi-line table cells, separates 2-column prose from tables, strips repeated running headers/footers across pages, and falls back to local OCR (`pdftoppm` + `tesseract`, installed in the API Docker image) for scanned PDFs (up to 30 pages). Cells are placed under the header column they sit beneath, so empty cells stay empty instead of shifting values into the wrong column; merged Word cells are repeated across the columns they span. Newsletter-style text in 2 to 4 columns is read column by column. Column-prose detection deliberately errs towards "table": misreading a table as prose would break which cell belongs to which row, while the reverse only costs formatting.
   - **Running headers and footers** are removed before chunking: lines in the top or bottom margin band that repeat at the same position on most pages, with digits ignored ("Page 3" ~ "Page 4"). Left in, a footer at the bottom of page 1 would open the chunk that continues on page 2, and its citation would say "pages 1–2".
   - **Symbol fonts**: characters drawn with the standard ZapfDingbats font (■, ●, ★ …) are decoded through the official table instead of being read as letters ("■1,20,000", not "n1,20,000"). A table cell whose text starts on the line above its row (other cells vertically centred) is kept in that row.
   - **Chunking (`chunk.ts`)**: Text is packed into ~1,100-char chunks with sentence-boundary overlap (~200 chars). Tables are never mixed with prose; long tables are split by row with the header row repeated on every chunk (including across page breaks).
   - **Heading path**: each chunk records the headings above it, outermost first ("Chapter 2. Business travel › 2.18 General guidance"), up to three levels. Levels come from Word heading styles, Markdown `#` depth, or in PDFs from font size. Long documents repeat subheadings ("Eligibility", "General guidance") in every chapter; the path is embedded with the chunk and shown to the model, so it can tell them apart.
   - **Sentence index ("search small, answer big")**: each chunk is also cut into spans (two sentences, or a table's header plus one row), embedded on their own in `chunk_spans` and pointing back to the chunk. See retrieval below.
   - **Local embeddings (`embeddings.ts`)**: Uses `Xenova/bge-small-en-v1.5` (384 dims) locally via `@huggingface/transformers` + ONNX so document text never leaves the server for indexing and large uploads don't hit API rate limits.
   - **Prompt-injection warning (`warnings.ts`)**: Scans chunks on ingest for instruction-like patterns (e.g. `"ignore previous instructions"`) and surfaces warnings to the user.

3. **Versioning (`api/migrations/001_init.sql`, `api/src/routes/documents.ts`)**
   - A new version is uploaded with **Upload new version** on the document, or automatically when a file with the same name is uploaded. It is read in full, like any upload.
   - **The new version replaces the old one; both are never searchable.** While the new file is processing, the old version keeps answering. When processing finishes, one transaction makes the new version current and deletes the old one, with its passages, sentence index, overview and cached answers. If processing fails, nothing changes and the old version stays.
   - Retrieval joins strictly on `documents.current_version_id = chunks.version_id`, so a superseded version can never reach an answer.
   - Conversations stay with the document and answer from the new version from then on. Earlier answers stay visible with the short excerpt they cited, flagged `outdated` ("ask again"), and are excluded from the conversation history sent to the model.

4. **Conversations belong to a document (`api/src/routes/chat.ts`)**
   - You pick a document and ask; each conversation is about that one document and searches only its current version. Follow-up questions carry the conversation's context.
   - A continued conversation always uses its own document, whatever the request says, and another user's document or conversation returns `404`.

5. **Hybrid retrieval & grounded answering (`api/src/chat/`)**
   - **Retrieval (`retrieve.ts`)**: Combines three ranked lists with Reciprocal Rank Fusion (RRF): pgvector cosine similarity on whole chunks, on spans (each chunk ranked by its best span), and Postgres full-text search, plus previous-question context for follow-ups. The model always receives whole chunks: a span finds the passage, the chunk gives the context.
   - **Relevance gate** (`retrieve.ts`, `rerank.ts`): decides whether to call the LLM at all.
     - _Clear yes_: every question word matches a passage, an exact code/number from the question appears ("E1067", "Q3"; a bare "2" doesn't count), or vector similarity is at least `RETRIEVAL_MIN_SCORE` (0.62).
     - _Borderline_: similarity between 0.50 and 0.62, a best span at 0.60 or more, or a match on a name only ("Tokyo"). A small local cross-encoder (`ms-marco-MiniLM-L-6-v2`, ~23 MB) reads the question with each passage, and with each passage's best span on its own, and decides. It only runs for these cases, so most questions don't pay for it. If it can't load, the gate falls back to a 0.58 similarity cutoff.
     - _"Not specified" is an answer_: when a retrieved passage says the document does not specify something ("This agreement does not specify … a governing court location") and names the question's subject, the question goes to the model, which reports that it is not specified, with a citation, instead of a bare "not found". Guards, from cases that leaked while building it: only verbs about what a text says (specify, state, define, mention, set out), since "the Provider does not provide X" describes a service; whole words ("office" is not "officer"); the question must already be close to the document's topic; and the shared word must be specific to that passage, not common across the document ("time" let "What time is it in Tokyo?" through).
     - _Otherwise_: "not found", without calling the LLM.
   - **Keyword ranking uses word rarity (IDF)**: a match on a rare word ("Engineering") outweighs matches on common ones ("company"), and a strong keyword hit is guaranteed a place in what the model sees.
   - **How the gate was calibrated** (real models, 12 documents in 5 formats including a 30-page report, a scanned notice and overlapping policies):
     - Tuning set: 65 questions about the documents (many paraphrased) and 30 off-topic ones. The passage holding the answer reached the model for 65/65; 30/30 off-topic questions were stopped.
     - Fresh set written after the last change and run once: 15/15 and 14/15. The leak ("What is the GDP of India?") had high similarity to a report chapter; the reranker scored it irrelevant but isn't consulted above 0.62. Gemini then has to cite or say not found, and uncited answers are rejected.
     - History: the first guess (0.45, similarity only) let half the off-topic questions through. Similarity alone overlaps (real table questions can score lower than off-topic ones), which is why borderline cases go to the reranker.
   - **Grounded generation (`answer.ts`, `llm.ts`)**: Chunks are wrapped in escaped `<source>` blocks marked as untrusted data. Every factual sentence must cite `[n]`; invalid/out-of-range citations are stripped, and responses with zero valid citations are rejected as `not_found`.
   - **How an answer reads (`answer.ts` prompt, `web/src/components/Answer.tsx`)**: the reply opens with the direct answer in bold (yes/no, the amount, the date, the rule), then what the reader needs to act on it, in plain words. Clauses are restated, not pasted, but every condition ("unless", "at least") is kept and figures are copied exactly. Under the reply, one "Based on" line names each source by section and page; clicking it, or a [n] marker in the text, opens the exact passage with the supporting sentence or table row highlighted.
   - **Citation support check (`checkCitationSupport`)**: when a cited sentence states figures (amounts, days, percentages), a citation to a passage that contains none of them is removed if another cited passage does contain them, so the evidence shown actually supports the sentence. Sentences whose figures appear in no cited passage are reported in the debug log.
   - **Timing**: every question logs one line with where the time went, e.g. `[chat] search 21ms · gate pass (similarity) · gemini-3.5-flash-lite 1840ms`, or `answered from the answer cache · no LLM call`. No question or document text is logged. Measured locally: search takes 10–30 ms, about 0.5 s when the reranker is consulted and about 0.9 s for list questions, so most of an answer's time is the Gemini call. Failovers are logged too: `[llm] <model>: HTTP 429 after 120ms`, or `[llm] <model> is slow (>5000ms): also asking <next model>`.
   - **Debugging retrieval**: set `DEBUG_RETRIEVAL=true` to log, as one JSON line per question, the gate decision and every retrieved chunk (id, document id, pages, heading path, similarity, span similarity, keyword match, text) in the order sent to the LLM, then which sources the answer cited. Off by default because it writes questions and document text to the logs.
   - **Document overviews (`summarize.ts`)**: Generates a cached per-version summary (covering up to 120k chars evenly sampled across the document) with citations and coverage percentage. It is made once per version, on request: requests for the same overview that arrive at the same time share one LLM call. It opens only from the **Overview** button in the conversation header; opening it again reads the stored overview (no LLM call). A new version starts without one.

6. **Real deletion (`api/src/routes/documents.ts`)**
   - `DELETE /documents/:id` hard-deletes the document row; `ON DELETE CASCADE` removes all its versions, chunks, embeddings, sentence index, cached overviews, cached answers and every conversation about it, messages included. Tests check that nothing is left behind.

---

## Decisions & trade-offs

- **Built, not assembled**: the RAG pipeline (parsing, chunking, hybrid search, relevance gate, citation checks, versioning, deletion) is written directly, with no LangChain, LlamaIndex or "chat with your docs" template. Gemini is used only to write the final answer from passages our code has already selected, and the answer is checked before it is shown.
- **Local embeddings (`bge-small-en-v1.5`) vs. hosted embedding API**: Chosen for privacy (raw chunks aren't sent to an external embedding endpoint) and zero quota/rate-limit issues on large uploads. Trade-off: ~35 MB embedding model plus a ~23 MB reranker downloaded on first run (cached in a Docker volume) and slower CPU indexing on very large files compared to batched cloud APIs.
- **Hybrid retrieval (pgvector + `tsvector` + RRF) in Postgres vs. external vector DB**: Keeps relational ownership (`user_id`), versioning (`current_version_id`), and cascading deletes atomic in one ACID transaction without syncing a separate vector store.
- **Two guards around the LLM vs. always-answer**: before it, a relevance gate decides whether the documents can answer at all (keyword match, similarity, and a small reranker for borderline cases); after it, an answer with no valid citation is replaced by "not found". Trade-off: some answerable but oddly phrased questions get "not found". That is the failure the users asked for ("a wrong answer is worse than no answer").
- **What leaves the server**: documents are parsed, embedded and reranked locally, and stored only in our Postgres. To write an answer, the question and the few selected passages (not whole documents) are sent to the Gemini API. This is the one point where document text leaves our infrastructure; a deployment that can't accept that would swap in a self-hosted model behind the same `llm.ts` interface. On Gemini's free tier, Google's terms allow submitted content to be used to improve its products and read by human reviewers, and advise against sending confidential information. Real users' documents therefore need the paid tier (billing enabled) or a self-hosted model; the free tier is fine for this demo's sample documents. If the optional NVIDIA backup is enabled, the same passages may go to NVIDIA instead, a second third party; its free API is licensed for research, development and testing only, so a shipped product would need NVIDIA's paid offering or no backup.
- **Versions of one document vs. uploading the new file as a separate document**: the user said "I often upload a newer version of a document. I can't have answers coming from the old one." If an updated file were just another upload, the old and new files would both stay searchable and the old one would keep answering in its conversations. A version tells the system the new file replaces the old one, so the switch can be atomic and the old version's content is deleted. Replacing is an explicit action (**Upload new version**, or the same file name) rather than a guess from similar names or content: names usually change between versions ("policy_v2_final.pdf"), and a wrong guess would either delete a document the user wanted to keep or leave an old one answering. Trade-off: the user has to say which document a file replaces when the name changed, and old versions can't be compared with or restored.
- **Hard delete vs. soft delete**: Ensures deleted documents and anything quoted from them, including their conversations, are genuinely gone, at the cost of no "undo" / trash bin.
- **Conversations per document vs. asking across all documents**: Each conversation is about one document, so it's always clear what an answer is based on, and deleting a document cleanly removes its conversations. Trade-off: you can't ask one question across several documents ("which policy covers X?") or compare two documents in one answer; you open each document's conversation instead. The retrieval layer still supports searching several documents, so cross-document chat could be added back as a separate mode.
- **Answer cache for first questions**: the first question of a conversation is cached per user and per document version (`answer_cache`), so asking the same thing again (ignoring case, spacing and the question mark) returns the earlier answer, with its citations, without calling Gemini. Follow-ups are never cached, because they depend on the conversation. Because the key is the document version, a new version or a delete removes the cached answers with it (ON DELETE CASCADE), so a cached answer can never come from an old version. Trade-offs: the exact earlier answer is repeated, even if the model would phrase it differently today, and an answer stored before a change to the answering prompt keeps being served until the document changes or the cache is cleared (see "Before deploying").
- **Large documents**: tested on two levels. (1) Generated 60, 150 and 300-page PDFs with facts hidden on late pages: processing took about 0.2 s per page (300 pages ≈ 1 minute, 658 chunks; ~0.3 s per page since the sentence index below) in the background, all 15 facts were ranked first with the right page cited (up to page 300), retrieval stayed under 60 ms, and off-topic questions were still stopped. (2) A harder 120-page handbook (`samples/large-handbook-120.pdf`) built around what actually goes wrong in long documents: a superseded 2024 and a current 2025 per-diem table, notice periods for employees and for contractors in different sections, a vendor table that runs over a page break, questions that don't reuse the document's wording, and "list all" questions whose answer is spread over eight sections. Run it yourself with `npm run eval:large -w api` (real models; this handbook plus the buried-facts one below).
  - What it found: single-fact questions were already right, including the look-alikes (the right section ranks first, the look-alike second, and both carry their headings, so the model can tell 2024 from 2025) and the split table (table chunks repeat their header row, and the citation points at the page the row is on). **List questions were not**: only 1–6 of the 8 departments reached the model, because answers only see the top 8 passages and filler that says "department head" a lot outranked them.
  - What changed: a question with "list", "all", "every" or "each" now gets a wider pool (40 candidates) re-ordered by the cross-encoder, sibling sections of the best matches (same heading family, e.g. "… spending rules", only for series of 2–30 sections) are added, a series is kept together, and the model gets 16 passages instead of 8. Result: 8/8 for all three wordings in about 1 s; the earlier 65 relevant / 30 off-topic question set is unchanged (65/65, 30/30), and off-topic list questions ("List all the planets") are still stopped. The model is also told that a list answer must not claim to be complete: it says these are the items found in the retrieved sections, because retrieval can't prove nothing else in a long document belongs on the list.
  - Limits: 25 MB per upload, 5,000 chunks (~2,000 pages), OCR for scanned PDFs up to 30 pages. A list with more than ~16 items, or one whose sections don't share a heading pattern, can still come back partial (the answer then says what it found rather than claiming completeness). A whole-document question ("summarise all of it") is what the overview is for.
- **Sentence index for long documents vs. sending the whole document to the model**: long documents bury key sentences in routine text, which dilutes a ~1,100-character chunk's embedding (and the reranker's reading of it). Rather than give Gemini whole documents (a 300-page file is ~150k tokens per question: free-tier limits, cost, and the whole document leaving the server every time), we index two-sentence spans alongside chunks, locally, and still send only the few selected chunks. Measured on `samples/buried-facts-120.pdf` (key facts mid-paragraph in topic-matched text, every section titled "General guidance", reworded questions): the answer reached the model for 8/11 questions before and 10/11 after, and was ranked first for 5/11 before and 10/11 after. Across all samples, scoped per document as the app searches (82 relevant questions, 40 off-topic questions × 14 documents): 76 → 79 answers reached the model, off-topic stopped 552 → 551 of 560 (every leak, before and after, is a near-topic question such as "What is the notice period at Infosys?" asked of a document that has a notice period; Gemini must still cite or say not found). Cost: about 9 spans per chunk, so processing takes ~0.3 s per page instead of ~0.2 (sorting texts by length before embedding batches recovered part of it). Documents uploaded before this change keep working with chunk-level search; re-uploading them builds their sentence index. Not done: having an LLM write context for every chunk at upload time (650 calls for 300 pages and the whole document sent to Google).
- **Answer first, evidence one click away vs. showing the excerpts under every answer**: we first showed each source as a card with the supporting sentence already highlighted, so checking took no clicks. In use, the yellow excerpts dominated and answers read like search results. Now the reply is the main thing on screen and the passage opens from a citation. Trade-off: one click to verify instead of none. The checks behind it are unchanged (an answer without a valid citation is rejected; a cited figure must appear in the cited passage), and restating clauses in plain words is the risky part, so the prompt requires keeping every condition and copying figures exactly.
- **Direct REST clients vs. SDKs**: no SDK for Gemini or NVIDIA, so the failover rules below are explicit and testable in one file (`llm.ts`).
- **Fast failover and an optional backup provider vs. waiting on one provider**: measured locally, the app's own work for a question takes 10–30 ms (up to ~0.9 s for list questions); the rest of the wait is the LLM call. Slow answers came from waiting on a struggling Gemini: the old client retried the same model with backoff after a 429 before trying anything else. Now a 429, 5xx, timeout (`LLM_TIMEOUT_MS`, 15 s; 60 s for the overview, which reads far more text) or unavailable model moves to the next model at once; if every model failed temporarily, one more round follows after a short wait. When `NVIDIA_API_KEY` is set, NVIDIA's OpenAI-compatible API (`NVIDIA_MODELS`, default `meta/llama-3.3-70b-instruct`) is tried after the Gemini models, and a call that hasn't answered within `LLM_HEDGE_MS` (5 s) also starts the next model in the list, Gemini or NVIDIA; the first answer wins and the other request is cancelled. The next model is always a different model and Gemini counts rate limits per model, so hedging never spends one model's allowance twice. Before this, a model that hung cost the full timeout (answers of about 30 s); now it costs about 5 s. Whichever model answers, the citation checks are the same. Trade-offs: a hedged question can cost two LLM calls; a backup model may phrase answers differently or follow the citation rules less well (uncited answers are still rejected); and a second provider sees passages (see "What leaves the server"). Not done: streaming (answers are validated before they are shown) and a local model (on a CPU server it would be slower than either API).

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
4. **Third-party LLM**: selected passages go to Gemini (see decisions). Free-tier quotas and model retirements can also make answers unavailable; the app fails over across `LLM_MODELS` and, if configured, to NVIDIA, and shows a clear "busy" message instead of failing silently.
5. **Account data has no self-service deletion**: documents and everything taken from them can be deleted, but the account itself (email, name, mobile number) can't be deleted from the app yet. Collecting a mobile number makes that gap matter more; next step is a "Delete my account" action that cascades to everything the account owns.
6. **Single-process ingestion**: parsing, OCR and embedding run inside the API process. Large concurrent uploads compete for CPU and memory, and an upload in progress during a restart is marked failed (the user re-uploads). Scaling out needs a worker queue.

---

## AI setup & reflection

- **Tool**: Claude (Claude Code) for planning, implementation and testing; I reviewed the changes and directed the testing.
- **Project instructions**: [`CLAUDE.md`](CLAUDE.md): stack, folder structure, the six non-negotiable rules taken from the user quotes, offline testing setup and conventions.
- **Main prompts inside the app**: the answering prompt (`SYSTEM_PROMPT` in `api/src/chat/answer.ts`), the overview prompt (`api/src/chat/summarize.ts`) and the shared rule that document text is untrusted data (`UNTRUSTED_SOURCES_RULE`).
- **One place the AI was wrong & how I caught it**: The AI wrote a header/footer filter for PDFs that removes lines repeated across pages (running titles, page numbers). To match "Page 1" with "Page 2" it ignored digits, and in a long employee table, rows like `E1067 | Pune | ...` look alike once digits are ignored, so real table rows were deleted as if they were footers. Nothing crashed; answers about those rows would simply have been "not found". I caught it by generating a 120-row table PDF and counting the IDs that came out of the parser: some were missing. The fix limits header/footer removal to single-cell lines at the same position on the page, and a test (`api/test/ingest.test.ts`) now asserts all 120 rows survive.
  - A second instance: a later two-column-prose heuristic treated a genuine two-column table with long cells (clause | obligation) as two paragraphs, separating each obligation from its clause. A test PDF built for that case showed it; the rule now requires a long first line and wrapped-sentence continuations, and otherwise keeps the table.
  - A third: the AI reported that the relevance gate stopped 30/30 off-topic questions. Re-running on the full document set showed 3 got through; it had measured after deleting a document. Two were bugs (a lone "2" in "World War 2" counted as an exact code match; a name-only match like "Tokyo" passed automatically), now fixed and covered by the reranker step.
  - A fourth, found by testing with a reviewer-style PDF: citations for section 4 said "pages 1–2" although its text is only on page 2. The page footer ("… | Page 1", two cells: title and page number) slipped past a filter that only removed single-cell lines, so it became the first text of the chunk after the heading. The same document showed a table row split by a cell that wraps above its row, and the ₹ position read as the letter "n" (a ZapfDingbats symbol). All three are fixed, and `api/test/ingest.test.ts` now checks every chunk's page range against the PDF's own per-page text.
  - A fifth: to answer "Which court has jurisdiction?" with "the agreement doesn't specify one" (the test document says so in section 11), the AI added a rule letting such "not specified" sentences past the relevance gate. Checked against off-topic questions, its first version let through "What is the Provider's registered office address?" ("office" matched "officer"), a sentence about a service ("the Provider does not provide…"), and "What time is it in Tokyo?" ("time" matched "arrival time"). Each was fixed (whole words, only verbs about what a text states, a shared word specific to that passage) and the cases are now in `npm run eval:large -w api`.

  - A sixth, in the large-document work: the AI's first test (60, 150 and 300-page PDFs) passed 15/15 and it reported that retrieval held up on long documents. But each planted fact had a word found nowhere else in the document, so keyword search found it trivially. Asked whether that was enough, it built a realistic 120-page test (look-alike sections, a table split over a page break, reworded and "list all" questions), which showed list questions reaching only 1–6 of 8 sections; that led to the list handling described above. In the same work its own test expected a clause on page 97 while the app cited page 98; the app was right (the vendor table adds a page), which was checked against the PDF's page text before changing anything. And it first measured the sentence index by searching all 14 documents at once, not one document per conversation as the app does, which gave misleading numbers until it was rerun per document.

## Demo video

[`docs/virelins-demo.mp4`](docs/virelins-demo.mp4) (1 min 50 s): sign-up, upload, a cited answer with its clause highlighted, a table question and a follow-up, the planted "the fee is ₹1" instruction ignored, a "not specified" and a "not found" answer, the overview, a new version replacing the old one, and deletion. The answer texts in this recording come from a local stand-in for Gemini ([`scripts/demo/demo-llm.mjs`](scripts/demo/demo-llm.mjs)); everything else is the running app, and [`scripts/demo/record.py`](scripts/demo/record.py) records it again with a real key.

It ends with the decision I'd defend hardest: **no answer without a source.** The app refuses to answer when retrieval finds nothing relevant, and rejects any answer the model can't cite. It sometimes says "not found" when the answer exists, and I'd keep that trade-off.
