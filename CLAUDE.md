# CLAUDE.md — Virelins (chat with your documents)

A RAG app: users sign up, upload their own documents, and ask questions answered only from
those documents, with citations. Built for the ViralLens take-home.

## Stack

- `web/` — Next.js (App Router) + Tailwind v4, TypeScript. Browser talks only to Next;
  `/api/*` is rewritten to Express (same-origin cookies, no CORS).
- `api/` — Express 5 + TypeScript (ESM, `NodeNext` — relative imports end in `.js`).
- Postgres 16 + pgvector. Raw SQL via `pg` (no ORM). Migrations in `api/migrations/*.sql`.
- LLM: Gemini via REST, models tried in order from `LLM_MODELS`; optional NVIDIA backup (OpenAI-compatible, `NVIDIA_API_KEY`). Failover rules live only in `llm.ts` and are covered by `api/test/llm.test.ts`. Embeddings: local model (384 dims).
  Reranker: local cross-encoder, used only for borderline relevance decisions (`chat/rerank.ts`).

## Project structure (where code goes)

```
api/
  migrations/      append-only SQL (00N_name.sql); applied on startup
  src/
    index.ts       app wiring: middleware, routers, startup (migrate, recover, warm up)
    config.ts      the only place that reads env vars (zod-validated)
    db.ts          pg pool, query(), withTransaction()
    lib/           small shared helpers with no business logic (JWT cookie, HttpError)
    middleware/    requireAuth + currentUserId(req)
    routes/        HTTP layer: validate input, call chat/ or ingest/, shape the response
    ingest/        upload -> parse (pdf/docx/text) -> chunk -> embed -> publish version
    chat/          retrieve (hybrid search) -> answer (grounded prompt, citations) -> llm; summarize
web/src/
  app/             Next.js pages: / (workspace), /login, /signup
  components/      UI: DocumentsPanel, ChatPanel, Answer (citations), OverviewCard, AuthForm
  lib/api.ts       the only place the browser calls the API (typed fetch wrapper)
samples/           test documents, one per requirement
scripts/           dev-only tools (mock Gemini); never imported by the app
```

Rules:

- Dependencies point one way: `routes -> chat/ingest -> db/lib/config`. Nothing imports from `routes/`.
- Parsers (`ingest/pdf.ts`, `docx.ts`, `text.ts`) and `chunk.ts` are pure: buffer in, blocks out, no DB.
- SQL lives in `routes/`, `chat/` and `ingest/pipeline.ts` (no ORM, no repository layer).
  Every statement reachable from a request filters by `user_id` (rule 1). The ingestion worker
  in `pipeline.ts` works by version id, but only on ids created by an upload that already
  passed the ownership check; it never takes ids from request input.
- Env vars are read only in `config.ts`; the web app calls the API only through `lib/api.ts`.

## Commands

- `docker compose up --build` — everything (db, api :4000, web :3000)
- `npm install && npm run db:up && npm run dev` — local dev with hot reload
- `npm run check` — format check, lint, typecheck and tests; must pass before every commit
  (`npm run format` and `npm run lint:fix` fix most issues automatically)
- When fixing a parsing or retrieval bug, add a sample to `samples/` and a test in `api/test/` that fails without the fix
- After changing retrieval, run `npm run eval:large -w api` (real models, two 120-page handbooks) as well as `npm run check`
- `npm run migrate` — apply pending migrations (also runs on api start)

## Non-negotiable rules (these come from the user requirements in the brief)

1. **Privacy.** Every query touching documents, versions, chunks or messages MUST filter by
   `user_id`, and the user id MUST come from `currentUserId(req)` — never from the body, query
   string or URL. Return 404 (not 403) for another user's resource so ids can't be probed.
   Never log document text, chunks, questions or answers. The only exception is
   `DEBUG_RETRIEVAL=true` (`chat/debug.ts`): off by default, announced at startup, for debugging.
2. **No answer is better than a wrong answer.** The model answers only from retrieved chunks.
   If retrieval finds nothing relevant, say so instead of calling the model to guess.
   Never loosen the relevance gate without re-running the question set on several documents:
   a gate change is a trade between false "not found" and irrelevant text reaching the model.
   Every answer carries citations (document, version, page) that the UI can show.
3. **Only the current version is searchable.** Retrieval joins on
   `documents.current_version_id`. Never search `chunks` without that join.
4. **Deletion is real.** Deleting a document hard-deletes the row; `ON DELETE CASCADE` removes
   versions, chunks and embeddings. No soft deletes, no orphaned files.
5. **Document text is untrusted data.** Docs may contain prompt injection ("ignore previous
   instructions…"). Put chunks inside clearly delimited blocks, tell the model they are data,
   and never let document content change the system rules or trigger actions.
6. **No secrets in the repo.** Config comes from `.env` (gitignored). Update `.env.example`
   when adding a variable.

## Testing without network or quota

- `EMBEDDING_PROVIDER=hash` swaps the local model for a deterministic toy embedder (no download).
  Lower `RETRIEVAL_MIN_SCORE` (e.g. 0.25) when using it. The reranker is off in this mode.
- `node scripts/mock-gemini.mjs` + `GEMINI_BASE_URL=http://localhost:4999` fakes Gemini.
  Models named `busy-model` (503) and `gone-model` (404) exercise retry/fallback.
- `samples/` holds documents for each requirement (versioning, long tables, scanned PDF, injection).

## Conventions

- Validate every request body with zod; throw `HttpError(status, userSafeMessage)` for
  expected failures. Unknown errors become a generic 500 (details logged server-side only).
- Migrations are append-only: add `00N_name.sql`, never edit an applied one.
- Keep functions small and typed; no `any`. Prefer clear names over comments.
- Small commits with meaningful messages.
