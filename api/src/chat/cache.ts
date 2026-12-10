import { query } from "../db.js";
import type { AnswerResult } from "./answer.js";

/**
 * Answers to questions already asked about the same document version, so asking again doesn't
 * call the LLM. Only the first question of a conversation is cached: follow-ups depend on the
 * conversation so far. Entries belong to one user and one version, and disappear with it.
 */

/** "When are invoices due?" and "  when are INVOICES due " are the same question. */
export function normaliseQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s?.!]+$/, "");
}

export async function cachedAnswer(
  userId: string,
  versionId: string,
  question: string,
): Promise<AnswerResult | null> {
  const { rows } = await query<{
    status: "answered" | "not_found";
    content: string;
    citations: AnswerResult["citations"];
    model: string | null;
  }>(
    "SELECT status, content, citations, model FROM answer_cache WHERE user_id = $1 AND version_id = $2 AND question = $3",
    [userId, versionId, normaliseQuestion(question)],
  );
  const row = rows[0];
  if (!row) return null;
  return row.status === "answered"
    ? { status: "answered", content: row.content, citations: row.citations, model: row.model ?? "cache" }
    : { status: "not_found", content: row.content, citations: [], model: row.model };
}

/**
 * Saves an answer the LLM produced. "Not found" decided before any LLM call is not saved:
 * it costs nothing to work out again.
 */
export async function saveAnswer(
  userId: string,
  versionId: string,
  question: string,
  result: AnswerResult,
): Promise<void> {
  if (result.model === null) return;
  await query(
    `INSERT INTO answer_cache (user_id, version_id, question, status, content, citations, model)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id, version_id, question) DO NOTHING`,
    [
      userId,
      versionId,
      normaliseQuestion(question),
      result.status,
      result.content,
      JSON.stringify(result.citations),
      result.model,
    ],
  ).catch(() => {}); // the version may have been replaced meanwhile; then there's nothing to cache
}
