import { config } from "../config.js";
import { query, withTransaction } from "../db.js";
import { embedQuery, toVectorLiteral } from "../ingest/embeddings.js";
import { bestRerankScore, rerankScores } from "./rerank.js";

/**
 * Hybrid retrieval over the user's own, current-version chunks.
 *
 * Vector search finds passages that mean the same thing; keyword search catches exact terms
 * that embeddings blur (codes, names, numbers like "E1067" or "Section 4.2"). The two ranked
 * lists are merged with Reciprocal Rank Fusion, which needs no score calibration.
 *
 * Search small, answer big: besides whole chunks (~1,100 characters), short spans of each chunk
 * (two sentences, or a table header plus one row) are searched too. A key sentence buried in
 * routine text matches far better on its own; the model still gets the whole chunk.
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
  /** Headings above the passage, outermost first. */
  headingPath: string | null;
  kind: "text" | "table";
  content: string;
  similarity: number | null; // cosine similarity, if found by vector search
  /** Best similarity of one of its spans (two sentences or one table row), if any. */
  spanSimilarity: number | null;
  keywordHit: boolean;
}

/** Why the relevance gate decided what it did (for debug logging). */
export interface GateDecision {
  relevant: boolean;
  reason:
    | "exact keyword match"
    | "similarity"
    | "reranker"
    | "fallback cutoff"
    | "states not specified"
    | "below threshold";
  bestSimilarity: number;
  bestSpanSimilarity: number;
  rerankScore: number | null;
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
  heading_path: string | null;
  kind: "text" | "table";
  content: string;
  similarity?: number;
  /** Span queries: the chunk's best-matching span. */
  span?: string;
}

const CANDIDATES = 20;
/** "List all...", "every department", "each city": the answer is spread over many passages. */
const LIST_LIMIT = 16;
const LIST_POOL = 40;

export function isListQuestion(question: string): boolean {
  return /\b(list|lists|every|each|all)\b/i.test(question);
}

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
/**
 * Span similarity from which the reranker is asked (spans are short, so their similarities run
 * higher than whole chunks'; calibrated separately, see README).
 */
const SPAN_RERANK_FROM = 0.6;
/** Cutoff used when the reranker can't run (calibrated on similarity alone, before the reranker). */
const FALLBACK_MIN_SCORE = 0.58;

const SELECT = `
  SELECT c.id, c.document_id, d.name AS document_name, c.version_id, v.version,
         c.page_start, c.page_end, c.heading, c.heading_path, c.kind, c.content`;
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
}): Promise<{ chunks: RetrievedChunk[]; relevant: boolean; gate: GateDecision }> {
  const listQuestion = isListQuestion(opts.question);
  const limit = opts.limit ?? (listQuestion ? LIST_LIMIT : 8);
  const candidates = listQuestion ? LIST_POOL : CANDIDATES;
  const docFilter = opts.documentIds?.length ? opts.documentIds : null;

  const queries = [opts.question];
  if (opts.previousQuestion) queries.push(`${opts.previousQuestion}\n${opts.question}`);
  const vectors = await Promise.all(queries.map(embedQuery));

  const { vectorLists, spanLists, keywordList } = await withTransaction(async (client) => {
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
         LIMIT ${candidates}`,
        [opts.userId, toVectorLiteral(vec), docFilter],
      );
      vectorLists.push(rows);
    }

    // Spans: best-matching span per chunk, as a ranked list of their chunks.
    const spanLists: Row[][] = [];
    for (const vec of vectors) {
      const { rows } = await client.query<Row>(
        `WITH hits AS (
           SELECT s.chunk_id, s.content AS span, 1 - (s.embedding <=> $2::vector) AS similarity
             FROM chunk_spans s JOIN documents d ON d.current_version_id = s.version_id
            WHERE s.user_id = $1 AND d.user_id = $1
              AND ($3::uuid[] IS NULL OR d.id = ANY($3::uuid[]))
            ORDER BY s.embedding <=> $2::vector
            LIMIT ${candidates * 3}
         )
         ${SELECT}, h.similarity, h.span
         ${FROM.replace("FROM chunks c", "FROM (SELECT DISTINCT ON (chunk_id) chunk_id, similarity, span FROM hits ORDER BY chunk_id, similarity DESC) h JOIN chunks c ON c.id = h.chunk_id")}
         ORDER BY h.similarity DESC
         LIMIT ${candidates}`,
        [opts.userId, toVectorLiteral(vec), docFilter],
      );
      spanLists.push(rows);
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
       LIMIT ${candidates}`,
      [opts.userId, opts.question, docFilter],
    );
    return { vectorLists, spanLists, keywordList };
  });

  // Codes, ids and numbers in the question ("E1067", "Q3", "4.2", "2026") are strong signals.
  // A bare one- or two-digit number is not: nearly every document contains a "2".
  const codes = (opts.question.match(/[A-Za-z]*\d[\w.\-/]*/g) ?? [])
    .map((t) => t.toLowerCase().replace(/[.\-/]+$/, ""))
    .filter((t) => /[a-z]/.test(t) || t.length >= 3);
  const names = namesIn(opts.question);

  // Reciprocal Rank Fusion
  const fused = new Map<string, Fused>();
  const add = (rows: Row[], source: "vector" | "span" | "keyword") => {
    rows.forEach((row, rank) => {
      const entry = fused.get(row.id) ?? {
        row,
        score: 0,
        similarity: null,
        spanSimilarity: null,
        bestSpan: null,
        match: null,
      };
      entry.score += 1 / (RRF_K + rank + 1);
      if (source === "vector" && row.similarity !== undefined) {
        entry.similarity = Math.max(entry.similarity ?? -1, Number(row.similarity));
      }
      if (
        source === "span" &&
        row.similarity !== undefined &&
        Number(row.similarity) > (entry.spanSimilarity ?? -1)
      ) {
        entry.spanSimilarity = Number(row.similarity);
        entry.bestSpan = row.span ?? null;
      }
      if (source === "keyword") {
        const match = keywordMatch(row, codes, names);
        if (match === "exact" || (match === "name" && entry.match === null)) entry.match = match;
      }
      fused.set(row.id, entry);
    });
  };
  vectorLists.forEach((rows) => add(rows, "vector"));
  spanLists.forEach((rows) => add(rows, "span"));
  add(keywordList, "keyword");

  // A strong keyword hit (every question word, or an exact code/name) earns a guaranteed place:
  // otherwise a passage found only by keyword search loses the fusion to many passages that
  // are mediocre in both lists (seen with "What still needs legal review?" against a long report).
  for (const entry of fused.values()) if (entry.match) entry.score += 1 / (RRF_K + 1);

  let ranked = [...fused.values()].sort((a, b) => b.score - a.score);
  if (listQuestion) ranked = await coverList(opts.question, ranked, { userId: opts.userId, docFilter });

  const chunks = ranked.slice(0, limit).map(({ row, similarity, spanSimilarity, bestSpan, match }) => ({
    id: row.id,
    documentId: row.document_id,
    documentName: row.document_name,
    versionId: row.version_id,
    version: row.version,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    heading: row.heading,
    headingPath: row.heading_path,
    kind: row.kind,
    content: row.content,
    similarity,
    spanSimilarity,
    keywordHit: match !== null,
    match,
    bestSpan,
  }));

  // Relevance gate: if nothing is relevant, don't ask the model at all. It can't answer from
  // irrelevant text, and it might be tempted to guess.
  //  - clear yes: an exact keyword match, or similarity at or above RETRIEVAL_MIN_SCORE;
  //  - borderline: similarity just under the cutoff, or a name-only match -> a cross-encoder
  //    reads question and passages together and decides (falls back to the old rule if it
  //    can't run);
  //  - otherwise: no.
  const bestSimilarity = Math.max(-1, ...chunks.map((c) => c.similarity ?? -1));
  const bestSpanSimilarity = Math.max(-1, ...chunks.map((c) => c.spanSimilarity ?? -1));
  const exact = chunks.some((c) => c.match === "exact");
  const nameOnly = chunks.some((c) => c.match === "name");
  let relevant = exact || bestSimilarity >= config.retrievalMinScore;
  let reason: GateDecision["reason"] = exact
    ? "exact keyword match"
    : relevant
      ? "similarity"
      : "below threshold";
  let rerankScore: number | null = null;
  if (
    !relevant &&
    (nameOnly || bestSimilarity >= config.rerankFromScore || bestSpanSimilarity >= SPAN_RERANK_FROM)
  ) {
    // The cross-encoder reads each passage, and also each passage's best span on its own:
    // a key sentence in a long passage is diluted for it just as for the embedding.
    rerankScore = await bestRerankScore(opts.question, [
      ...chunks.map((c) => sectionText(c.headingPath ?? c.heading, c.content)),
      ...chunks.flatMap((c) => (c.bestSpan ? [sectionText(c.headingPath ?? c.heading, c.bestSpan)] : [])),
    ]);
    // Without the reranker, fall back to the cutoff calibrated for similarity alone.
    relevant =
      rerankScore === null
        ? nameOnly || bestSimilarity >= FALLBACK_MIN_SCORE
        : rerankScore >= config.rerankMinScore;
    reason = rerankScore === null ? "fallback cutoff" : "reranker";
  }
  // "Which court has jurisdiction?" against "This agreement does not specify ... a governing court
  // location": the passage doesn't name a court, so similarity and the reranker say no, but the
  // document does answer: it says it isn't specified. That statement goes to the model, which
  // reports it with a citation instead of a bare "not found".
  // Only for questions already close to the document's topic (the reranker's band): one shared
  // word ("time", "court") is too weak on its own, and let "What time is it in Tokyo?" through.
  if (
    !relevant &&
    Math.max(bestSimilarity, bestSpanSimilarity) >= config.rerankFromScore &&
    chunks.some((c) =>
      notSpecifiedSubjects(opts.question, c.content).some(
        // The shared word must be specific to that passage, not a word used all over the
        // document ("time" in a services contract): at most one other candidate passage has it.
        (word) => [...fused.values()].filter((e) => mentions(e.row.content, word)).length <= 2,
      ),
    )
  ) {
    relevant = true;
    reason = "states not specified";
  }
  return {
    chunks: chunks.map(({ match: _match, bestSpan: _span, ...chunk }) => chunk),
    relevant,
    gate: { relevant, reason, bestSimilarity, bestSpanSimilarity, rerankScore },
  };
}

type Fused = {
  row: Row;
  score: number;
  similarity: number | null;
  spanSimilarity: number | null;
  /** The chunk's best-matching span, if span search found it. */
  bestSpan: string | null;
  match: "exact" | "name" | null;
};

function sectionText(section: string | null, content: string): string {
  return section ? `${section}\n${content}` : content;
}

/** "Section 14. Engineering spending rules" -> "spending rules": what sibling sections share. */
function headingFamily(heading: string | null): string | null {
  if (!heading) return null;
  const words = heading
    .replace(/^\s*(section|part|chapter|clause|annex|appendix)?\s*[\d.]+[.):]?\s*/i, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.length >= 3 ? words.slice(-2).join(" ") : null;
}

/**
 * A list question needs coverage, not one best passage: "every department's approval limit" is
 * spread over eight sections, and with only the top 8 passages some are silently missed
 * (measured: 1-6 of 8 found). So: take a wider pool, add the sibling sections of the best
 * matches (same heading family, e.g. "... spending rules"), and let the cross-encoder, which
 * reads question and passage together, order them. Without the reranker, fusion order stays.
 */
async function coverList(
  question: string,
  ranked: Fused[],
  scope: { userId: string; docFilter: string[] | null },
): Promise<Fused[]> {
  const pool = ranked.slice(0, LIST_POOL);
  const text = (r: Row) => sectionText(r.heading_path ?? r.heading, r.content);
  // Cross-encoder scores when it can run; otherwise the fusion order stands in for them.
  const reranked = await rerankScores(
    question,
    pool.map((e) => text(e.row)),
  );
  const scored = pool.map((entry, i) => ({ entry, score: reranked ? reranked[i]! : -i }));

  // Heading families of the strongest matches, e.g. "spending rules".
  const families = new Map<string, string>(); // family -> version id
  for (const { entry, score } of [...scored].sort((a, b) => b.score - a.score).slice(0, reranked ? 5 : 3)) {
    const family = headingFamily(entry.row.heading);
    if (family && (!reranked || score >= config.rerankMinScore)) families.set(family, entry.row.version_id);
  }
  const have = new Set(pool.map((e) => e.row.id));
  for (const [family, versionId] of families) {
    const { rows } = await query<Row>(
      `${SELECT} ${FROM} AND c.version_id = $2 AND lower(c.heading) LIKE '%' || $4
       ORDER BY c.chunk_index LIMIT 31`,
      [scope.userId, versionId, scope.docFilter, family],
    );
    // 2-30 members is a series of sections; more is a generic heading ("... procedures").
    const siblings = rows.filter((r) => !have.has(r.id) && headingFamily(r.heading) === family);
    if (rows.length > 30 || siblings.length === 0) continue;
    const siblingScores = reranked ? await rerankScores(question, siblings.map(text)) : null;
    siblings.forEach((row, i) => {
      have.add(row.id);
      scored.push({
        entry: { row, score: 0, similarity: null, spanSimilarity: null, bestSpan: null, match: null },
        score: siblingScores ? siblingScores[i]! : -LIST_POOL - i,
      });
    });
  }

  // A series is listed together: each member ranks with its family's best score (own score
  // breaks ties), so "Legal spending rules" isn't dropped below filler that merely says
  // "department head" a lot.
  const best = new Map<string, number>();
  for (const { entry, score } of scored) {
    const family = headingFamily(entry.row.heading);
    if (family && families.has(family)) best.set(family, Math.max(best.get(family) ?? -Infinity, score));
  }
  const rank = (e: Fused, own: number) => best.get(headingFamily(e.row.heading) ?? "") ?? own;
  return scored
    .sort((a, b) => rank(b.entry, b.score) - rank(a.entry, a.score) || b.score - a.score)
    .map((s) => s.entry);
}

/**
 * A sentence saying the document doesn't specify or state something. Only verbs about what a text
 * says: "provide", "include" or "cover" also describe services ("The Provider does not provide
 * cybersecurity response"), which is a fact about the service, not a gap in the document.
 */
const NOT_SPECIFIED =
  /\b(?:does not|doesn't|do not|did not|is not|are not|isn't|aren't|was not|were not)\s+(?:specify|specified|state|stated|define|defined|mention|mentioned|set out)\b|\bnot (?:specified|stated|defined|mentioned|set out)\b|\bno\s+(?:\w+\s+){1,3}(?:is|are|has been|have been)\s+(?:specified|defined|stated|set out)\b/i;

const QUESTION_NOISE = new Set(
  "what which when where whom whose does have there their about this that these those with from into under over many much tell give list show find document documents agreement contract policy guaranteed specified".split(
    " ",
  ),
);

/** "Courts", "court's" and "court" are the same word; "office" and "officer" are not. */
function baseWord(word: string): string {
  return word.replace(/'s$/, "").replace(/(?:es|s)$/, "");
}

/**
 * Words of the question (4+ letters) that appear in a sentence of the passage saying something is
 * not specified. None means the passage says nothing about the question's subject being missing.
 */
export function notSpecifiedSubjects(question: string, passage: string): string[] {
  const subjects = new Set(words(question).filter((w) => !QUESTION_NOISE.has(w)));
  if (subjects.size === 0) return [];
  const found = new Set<string>();
  for (const sentence of passage.match(/[^.!?]+[.!?]?/g) ?? []) {
    if (!NOT_SPECIFIED.test(sentence)) continue;
    for (const w of words(sentence)) if (subjects.has(w)) found.add(w);
  }
  return [...found];
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z'-]{3,}/g) ?? []).map(baseWord);
}

function mentions(text: string, word: string): boolean {
  return words(text).includes(word);
}
