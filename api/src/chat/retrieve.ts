import { config } from "../config.js";
import { query, withTransaction } from "../db.js";
import { embedQuery, toVectorLiteral } from "../ingest/embeddings.js";
import { bestRerankScore } from "./rerank.js";

/**
 * Hybrid retrieval over the user's own, current-version chunks.
 *
 * Vector search finds passages that mean the same thing; keyword search catches exact terms
 * that embeddings blur (codes, names, numbers like "E1067" or "Section 4.2"). The two ranked
 * lists are merged with Reciprocal Rank Fusion, which needs no score calibration.
 *
 * Privacy and versioning are enforced in the SQL itself, not in application code:
 *   c.user_id = $user                      -> only this user's chunks
 *   JOIN documents d ON d.current_version_id = c.version_id
 *                                          -> only the live version of each document
 */

export interface RetrievedChunk {
  id: string;
  documentId: string;
  documentName: string;
  versionId: string;
  version: number;
  pageStart: number | null;
  pageEnd: number | null;
  heading: string | null;
  kind: "text" | "table";
  content: string;
  similarity: number | null; // cosine similarity, if found by vector search
  keywordHit: boolean;
}

/**
 * "exact": the passage contains every meaningful word of the question, or a code/number from it.
 * "name": it only shares a name with the question. That is a weaker signal (a document can
 * mention Tokyo without saying what time it is there), so the gate double-checks it.
 */
function keywordMatch(
  row: { all_terms?: boolean; content: string },
  codes: string[],
  names: string[],
): "exact" | "name" | null {
  if (row.all_terms) return "exact";
  const text = row.content.toLowerCase();
  if (codes.some((code) => text.includes(code))) return "exact";
  if (names.some((name) => new RegExp(`\\b${name}\\b`).test(text))) return "name";
  return null;
}

/**
 * Capitalised words after the first one ("Bengaluru", "Priya", "Acme") are names. Table rows
 * embed poorly, so a question about a name in a table can score low on similarity; the name
 * itself appearing in the chunk is a strong signal that the chunk is about it.
 */
function namesIn(question: string): string[] {
  return question
    .split(/\s+/)
    .slice(1)
    .map((w) => w.replace(/[^\p{L}\p{N}-]/gu, ""))
    .filter((w) => /^\p{Lu}\p{Ll}{2,}/u.test(w))
    .map((w) => w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
}

interface Row {
  id: string;
  document_id: string;
  document_name: string;
  version_id: string;
  version: number;
  page_start: number | null;
  page_end: number | null;
  heading: string | null;
  kind: "text" | "table";
  content: string;
  similarity?: number;
}

const CANDIDATES = 20;

let iterativeScan: Promise<boolean> | null = null;
/** hnsw.iterative_scan exists from pgvector 0.8; setting it on older versions is an error. */
function supportsIterativeScan(): Promise<boolean> {
  iterativeScan ??= query<{ extversion: string }>(
    "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
  )
    .then(({ rows }) => {
      const [major = 0, minor = 0] = (rows[0]?.extversion ?? "0.0").split(".").map(Number);
      return major > 0 || minor >= 8;
    })
    .catch(() => false);
  return iterativeScan;
}
const RRF_K = 60;
/** Cutoff used when the reranker can't run (calibrated on similarity alone, before the reranker). */
const FALLBACK_MIN_SCORE = 0.58;

const SELECT = `
  SELECT c.id, c.document_id, d.name AS document_name, c.version_id, v.version,
         c.page_start, c.page_end, c.heading, c.kind, c.content`;
const FROM = `
    FROM chunks c
    JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id
    JOIN document_versions v ON v.id = c.version_id
   WHERE c.user_id = $1 AND d.user_id = $1
     AND ($3::uuid[] IS NULL OR c.document_id = ANY($3::uuid[]))`;

export async function retrieve(opts: {
  userId: string;
  question: string;
  /** previous question in the conversation, so follow-ups like "and for sick leave?" have context */
  previousQuestion?: string;
  documentIds?: string[];
  limit?: number;
}): Promise<{ chunks: RetrievedChunk[]; relevant: boolean }> {
  const limit = opts.limit ?? 8;
  const docFilter = opts.documentIds?.length ? opts.documentIds : null;

  const queries = [opts.question];
  if (opts.previousQuestion) queries.push(`${opts.previousQuestion}\n${opts.question}`);
  const vectors = await Promise.all(queries.map(embedQuery));

  const { vectorLists, keywordList } = await withTransaction(async (client) => {
    // With a WHERE filter, HNSW can return fewer rows than asked for (it filters after
    // searching). pgvector >= 0.8 can keep scanning until enough rows pass the user filter.
    if (await supportsIterativeScan()) {
      await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
    }
    await client.query("SET LOCAL hnsw.ef_search = 100");

    const vectorLists: Row[][] = [];
    for (const vec of vectors) {
      const { rows } = await client.query<Row>(
        `${SELECT}, 1 - (c.embedding <=> $2::vector) AS similarity
         ${FROM}
         ORDER BY c.embedding <=> $2::vector
         LIMIT ${CANDIDATES}`,
        [opts.userId, toVectorLiteral(vec), docFilter],
      );
      vectorLists.push(rows);
    }

    // Keyword search ranked by how rare the matched words are in this user's documents (IDF).
    // Plain any-term ranking lets a common word ("company", in most chunks) outrank the one
    // table row that holds the rare word ("engineers" -> "Engineering | 1,240").
    // all_terms marks chunks that contain every meaningful word of the question.
    const { rows: keywordList } = await client.query<Row & { all_terms: boolean }>(
      `WITH scope AS (
         SELECT c.id, c.tsv ${FROM}
       ),
       total AS (SELECT count(*)::float AS n FROM scope),
       terms AS (
         SELECT DISTINCT lex, to_tsquery('simple', quote_literal(lex)) AS tq
           FROM unnest(tsvector_to_array(to_tsvector('english', $2))) AS lex
       ),
       weights AS (
         SELECT t.tq, ln((total.n + 1) / (count(s.id) + 0.5)) AS idf
           FROM terms t CROSS JOIN total LEFT JOIN scope s ON s.tsv @@ t.tq
          GROUP BY t.tq, total.n
       ),
       scored AS (
         SELECT s.id, sum(w.idf) AS score FROM scope s JOIN weights w ON s.tsv @@ w.tq GROUP BY s.id
       )
       ${SELECT}, c.tsv @@ plainto_tsquery('english', $2) AS all_terms
       ${FROM.replace("FROM chunks c", "FROM scored, chunks c")}
         AND c.id = scored.id
       ORDER BY scored.score DESC
       LIMIT ${CANDIDATES}`,
      [opts.userId, opts.question, docFilter],
    );
    return { vectorLists, keywordList };
  });

  // Codes, ids and numbers in the question ("E1067", "Q3", "4.2", "2026") are strong signals.
  // A bare one- or two-digit number is not: nearly every document contains a "2".
  const codes = (opts.question.match(/[A-Za-z]*\d[\w.\-/]*/g) ?? [])
    .map((t) => t.toLowerCase().replace(/[.\-/]+$/, ""))
    .filter((t) => /[a-z]/.test(t) || t.length >= 3);
  const names = namesIn(opts.question);

  // Reciprocal Rank Fusion
  const fused = new Map<
    string,
    { row: Row; score: number; similarity: number | null; match: "exact" | "name" | null }
  >();
  const add = (rows: Row[], source: "vector" | "keyword") => {
    rows.forEach((row, rank) => {
      const entry = fused.get(row.id) ?? { row, score: 0, similarity: null, match: null };
      entry.score += 1 / (RRF_K + rank + 1);
      if (source === "vector" && row.similarity !== undefined) {
        entry.similarity = Math.max(entry.similarity ?? -1, Number(row.similarity));
      }
      if (source === "keyword") {
        const match = keywordMatch(row, codes, names);
        if (match === "exact" || (match === "name" && entry.match === null)) entry.match = match;
      }
      fused.set(row.id, entry);
    });
  };
  vectorLists.forEach((rows) => add(rows, "vector"));
  add(keywordList, "keyword");

  // A strong keyword hit (every question word, or an exact code/name) earns a guaranteed place:
  // otherwise a passage found only by keyword search loses the fusion to many passages that
  // are mediocre in both lists (seen with "What still needs legal review?" against a long report).
  for (const entry of fused.values()) if (entry.match) entry.score += 1 / (RRF_K + 1);

  const chunks = [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ row, similarity, match }) => ({
      id: row.id,
      documentId: row.document_id,
      documentName: row.document_name,
      versionId: row.version_id,
      version: row.version,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      heading: row.heading,
      kind: row.kind,
      content: row.content,
      similarity,
      keywordHit: match !== null,
      match,
    }));

  // Relevance gate: if nothing is relevant, don't ask the model at all. It can't answer from
  // irrelevant text, and it might be tempted to guess.
  //  - clear yes: an exact keyword match, or similarity at or above RETRIEVAL_MIN_SCORE;
  //  - borderline: similarity just under the cutoff, or a name-only match -> a cross-encoder
  //    reads question and passages together and decides (falls back to the old rule if it
  //    can't run);
  //  - otherwise: no.
  const bestSimilarity = Math.max(-1, ...chunks.map((c) => c.similarity ?? -1));
  const exact = chunks.some((c) => c.match === "exact");
  const nameOnly = chunks.some((c) => c.match === "name");
  let relevant = exact || bestSimilarity >= config.retrievalMinScore;
  if (!relevant && (nameOnly || bestSimilarity >= config.rerankFromScore)) {
    const score = await bestRerankScore(
      opts.question,
      chunks.map((c) => (c.heading ? `${c.heading}\n${c.content}` : c.content)),
    );
    // Without the reranker, fall back to the cutoff calibrated for similarity alone.
    relevant =
      score === null ? nameOnly || bestSimilarity >= FALLBACK_MIN_SCORE : score >= config.rerankMinScore;
  }
  return { chunks: chunks.map(({ match: _match, ...chunk }) => chunk), relevant };
}
